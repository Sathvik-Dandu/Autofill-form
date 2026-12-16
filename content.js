/**
 * content.js — runs inside every page/frame (declared in manifest, and injected on demand by the
 * background worker into tabs that were already open before the extension was installed).
 *
 * Provides:
 *   globalThis.__DFA_RUN__({mode, rules, topHost})  — one synchronous scan+fill pass, returns stats.
 *       Called by the background worker through chrome.scripting.executeScript for the bulk button.
 *   Automatic filling — MutationObserver (debounced, throttled) that fills EMPTY matching fields
 *       on load, in SPAs and in dynamically inserted forms.
 *
 * Load order (manifest): storage.js, fieldMatcher.js, fieldDetector.js, formFiller.js, content.js
 */
(function (root) {
  'use strict';

  // Guard: never attach listeners/observers twice. A copy left over from before an extension reload is cut off
  // from Chrome (its buttons and storage calls fail), so it is shut down and replaced instead of kept.
  const prevCopy = root.__DFA_LOADED__;
  if (prevCopy && (typeof prevCopy !== 'object' || prevCopy.alive())) return;
  if (prevCopy && prevCopy.kill) { try { prevCopy.kill(); } catch (e) { /* ignore */ } }
  root.__DFA_LOADED__ = { alive: () => extensionAlive() && !state.dead, kill: () => teardown() };
  // UI drawn by a dead copy (possibly in another script world) cannot be reached any other way: remove it.
  try { root.document.querySelectorAll('dfa-assistant-ui').forEach((n) => n.remove()); } catch (e) { /* ignore */ }

  const DFA = root.DFA;
  if (!DFA || !DFA.storage || !DFA.matcher || !DFA.detector || !DFA.filler) return;

  const cfg = Object.assign({ debounceMs: 500, maxRunsPer10s: 15, ruleChangeDelayMs: 1200 }, root.__DFA_TEST_CONFIG__ || {});
  const state = { rules: [], fieldmap: {}, settings: { autoFill: true }, observer: null, timer: null, runs: [], dead: false };
  const lastResult = new WeakMap();   // element -> what the most recent fill pass did to it (used by diagnostics)

  /** Hostname of the top-level page this frame belongs to (website-specific rules key off it). */
  function getTopHost() {
    try { if (root.top === root) return root.location.hostname; } catch (e) { /* cross-origin */ }
    try {
      const ao = root.location.ancestorOrigins;
      if (ao && ao.length) return new URL(ao[ao.length - 1]).hostname;
    } catch (e) { /* ignore */ }
    try { if (root.document.referrer) return new URL(root.document.referrer).hostname; } catch (e) { /* ignore */ }
    return root.location.hostname;
  }

  /** Rule for a field: a field the user assigned by hand wins; otherwise smart matching by name. */
  function resolveField(el, signals, compiled, remembered, fpCache) {
    if (remembered && remembered.size) {
      let rid = remembered.get(DFA.detector.fingerprintOf(el, fpCache));
      // A field remembered for a whole family of sites (all *.mn.co): its texts may name the site, so fall back to
      // the field's kind, but only when this is the one fillable field of that kind on the page.
      if (!rid && remembered.loose && remembered.loose.size) {
        const lk = DFA.detector.looseKeyOf(el);
        const lr = remembered.loose.get(lk);
        if (lr && looseIsUnique(el, lk, fpCache)) rid = lr;
      }
      const c = rid && compiled.find((x) => x.rule.id === rid);
      if (c) {
        return { kind: 'match', match: { rule: c.rule, score: 1000, tier: 'exact', method: 'remembered', methodLabel: 'Field you assigned', acrossSites: !!(remembered.across && remembered.across.has(rid)),
          explanation: 'You told the extension to use this rule for this field.', term: c.rule.nameText, fieldText: '', source: 'remembered' } };
      }
    }
    return DFA.matcher.resolve(signals, compiled);
  }
  function rememberedMap(opts, hosts) {
    const list = Array.isArray(opts.fieldmap) ? opts.fieldmap : DFA.storage.mapForHosts(state.fieldmap, hosts);
    const m = new Map(list.map((x) => [x.key, x.ruleId]));
    m.across = new Set(list.filter((x) => String(x.scope || '').startsWith('*.')).map((x) => x.ruleId));
    m.loose = new Map(list.filter((x) => x.loose && String(x.scope || '').startsWith('*.')).map((x) => [x.loose, x.ruleId]));
    return m;
  }
  /** Is el the only fillable field on the page with this loose key? (cached per scan) */
  function looseIsUnique(el, lk, cache) {
    const ck = '__loose__';
    let counts = cache && cache.get(ck);
    if (!counts) {
      counts = new Map();
      try {
        DFA.detector.collectFields(root.document).forEach((f) => {
          if (f.el === root.document.body || !DFA.detector.isVisible(f.el)) return;
          const k = DFA.detector.looseKeyOf(f.el);
          counts.set(k, (counts.get(k) || 0) + 1);
        });
      } catch (e) { /* ignore */ }
      if (cache) cache.set(ck, counts);
    }
    return counts.get(lk) === 1;
  }

  /**
   * One scan + fill pass over this document.
   * @param {{mode:'replace'|'auto', rules?:Array, topHost?:string}} opts
   */
  function runFill(opts) {
    opts = opts || {};
    const mode = opts.mode === 'replace' ? 'replace' : 'auto';
    const rules = Array.isArray(opts.rules) ? opts.rules : state.rules;
    const hosts = [opts.topHost || getTopHost(), root.location.hostname];
    const compiled = DFA.matcher.compileRules(DFA.storage.rulesForHosts(rules, hosts));
    const remembered = rememberedMap(opts, hosts);
    const fpCache = new Map();

    const stats = { mode, isTop: (function () { try { return root.top === root; } catch (e) { return false; } })(),
      fields: 0, matched: 0, filled: 0, replaced: 0, unchanged: 0, skipped: 0, unmatched: 0, failed: 0, ambiguous: 0, smart: 0, notes: [] };
    const note = (t) => { if (stats.notes.length < 8) stats.notes.push(t); };

    let fields = [];
    try { fields = DFA.detector.collectFields(root.document); } catch (e) { stats.notes.push('scan error: ' + e.message); }
    stats.fields = fields.length;

    for (const f of fields) {
      let res = { kind: 'none' };
      try { res = resolveField(f.el, DFA.detector.getFieldSignals(f.el), compiled, remembered, fpCache); } catch (e) { res = { kind: 'none' }; }
      if (res.kind === 'none') { stats.unmatched++; continue; }   // unknown field: skipped silently, never guessed
      if (res.kind === 'ambiguous') {                              // several rules fit equally well: do not guess
        stats.ambiguous++;
        const names = res.candidates.map((c) => c.rule.nameText);
        lastResult.set(f.el, { status: 'ambiguous', names });
        note('Several rules match one field (' + names.join(' / ') + '). Left unchanged.');
        continue;
      }
      const match = res.match;
      if (mode === 'auto' && match.tier === 'fuzzy' && !DFA.matcher.CONFIG.autoFuzzy) {
        // close-spelling matches are only applied when YOU press the bulk button
        stats.matched++; stats.skipped++;
        lastResult.set(f.el, { status: 'skipped', reason: 'fuzzy-auto', term: match.term });
        continue;
      }
      stats.matched++;
      const r = DFA.filler.fillField(f.el, f.kind, match.rule.value, mode);
      lastResult.set(f.el, { status: r.status, reason: r.reason, term: match.term });
      if (r.status === 'filled' || r.status === 'replaced') state.lastFilled = f.el;
      if (r.status === 'filled') stats.filled++;
      else if (r.status === 'replaced') stats.replaced++;
      else if (r.status === 'unchanged') stats.unchanged++;
      else if (r.status === 'failed') { stats.failed++; note(match.term + ': ' + r.reason); }
      else { stats.skipped++; if (mode === 'replace') note(match.term + ': ' + r.reason); }
      if ((r.status === 'filled' || r.status === 'replaced') && (match.tier === 'synonym' || match.tier === 'fuzzy')) stats.smart++;
    }
    // Drop the DOM mutations we just caused so the observer cannot re-trigger itself.
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
    return stats;
  }

  // Fields that are never worth listing in a report (buttons, hidden inputs, checkboxes, invisible elements).
  const QUIET_REASONS = /^(hidden|type-(hidden|submit|button|reset|image|checkbox|radio))$/;

  /** Work out what happened / would happen to one field, as plain codes (the popup turns them into words). */
  function describeField(it, compiled, rules, ctx) {
    const el = it.el;
    let signals = [];
    try { signals = DFA.detector.getFieldSignals(el); } catch (e) { /* ignore */ }
    let label = 'Unlabelled field';
    try { label = DFA.detector.getDisplayLabel(el, signals); } catch (e) { /* ignore */ }
    const out = {
      label, kind: it.kind || '', outcome: 'skipped', reasonCode: '', term: '', ruleName: '', method: '', methodLabel: '', explanation: '',
      candidates: [], detail: '', hide: false,
      // raw technical fields (kept for debugging / backwards compatibility)
      tag: el.tagName.toLowerCase() + (el.type && el.tagName === 'INPUT' ? '[' + el.type + ']' : ''),
      id: el.id || '', name: (el.getAttribute && el.getAttribute('name')) || '',
      eligible: it.eligible, reason: it.reason || '',
      signals: signals.slice(0, 8).map((x) => x.source + ': ' + String(x.text).slice(0, 60)),
      match: '',
    };
    if (!it.eligible) {
      out.reasonCode = it.reason || 'unknown';
      out.hide = QUIET_REASONS.test(out.reasonCode);
      return out;
    }
    let res = { kind: 'none' };
    try { res = resolveField(el, signals, compiled, ctx && ctx.remembered, ctx && ctx.fpCache); } catch (e) { /* ignore */ }
    if (res.kind === 'none') {
      out.outcome = 'nomatch';
      out.reasonCode = rules ? 'no-match' : 'no-rules';
      return out;
    }
    if (res.kind === 'ambiguous') {
      out.outcome = 'ambiguous'; out.reasonCode = 'ambiguous';
      out.candidates = res.candidates.map((c) => c.rule.nameText);
      return out;
    }
    const m = res.match;
    out.term = m.term; out.ruleName = m.rule.nameText; out.method = m.method; out.methodLabel = m.methodLabel;
    out.explanation = m.explanation; out.match = 'rule "' + m.term + '" via ' + m.source;
    const value = m.rule.value;
    const peek = DFA.filler.inspect(el, it.kind, value);
    const last = lastResult.get(el);
    if (peek.same) { out.outcome = 'filled'; out.reasonCode = 'filled'; return out; }
    if (!peek.applicable) { out.outcome = 'attention'; out.reasonCode = peek.why; out.detail = String(value).slice(0, 40); return out; }
    if (last && last.status === 'failed') { out.outcome = 'failed'; out.reasonCode = last.reason || 'failed'; return out; }
    if (m.tier === 'fuzzy' && last && last.reason === 'fuzzy-auto') { out.outcome = 'skipped'; out.reasonCode = 'fuzzy-auto'; return out; }
    if (last && last.status === 'skipped' && (last.reason === 'focused' || last.reason === 'user-cleared')) { out.outcome = 'skipped'; out.reasonCode = last.reason; return out; }
    if (peek.hasContent) { out.outcome = 'skipped'; out.reasonCode = 'has-content'; return out; }
    out.outcome = 'ready'; out.reasonCode = 'not-filled-yet';
    return out;
  }

  /**
   * Diagnostics: report what this frame contains and how each field was (not) matched. Changes nothing.
   * Technical detail goes to the browser console; the popup shows the plain-English version.
   */
  function diagnose(opts) {
    opts = opts || {};
    const hosts = [opts.topHost || getTopHost(), root.location.hostname];
    const rules = Array.isArray(opts.rules) ? opts.rules : state.rules;
    const applicable = DFA.storage.rulesForHosts(rules, hosts);
    const compiled = DFA.matcher.compileRules(applicable);
    const isTop = (function () { try { return root.top === root; } catch (e) { return false; } })();
    let items = [];
    try { items = DFA.detector.inspectAll(root.document); } catch (e) { /* ignore */ }
    const ctx = { remembered: rememberedMap(opts, hosts), fpCache: new Map() };
    const fields = items.slice(0, 80).map((it) => describeField(it, compiled, compiled.length, ctx));
    try {
      if (root.console && console.groupCollapsed) {
        console.groupCollapsed('[Dynamic Form Assistant] technical details (' + root.location.href.slice(0, 80) + ')');
        console.table(fields.map((f) => ({ label: f.label, tag: f.tag, id: f.id, name: f.name, eligible: f.eligible, ineligibleReason: f.reason,
          outcome: f.outcome, reasonCode: f.reasonCode, matchedRule: f.term, method: f.method, clues: f.signals.join(' | ') })));
        console.groupEnd();
      }
    } catch (e) { /* console unavailable */ }
    return { url: root.location.href.slice(0, 120), isTop, rules: compiled.length, fields };
  }

  /* ---------------- "fill the field I'm in" ---------------- */

  function deepActive(doc) {
    let a = doc.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  /** The editable element that currently has the cursor in THIS frame, or why there is none. */
  function focusTarget() {
    const doc = root.document;
    let a = deepActive(doc);
    // Clicking the pinned panel moves focus into it; the field you were in is still the one you mean.
    if (a && ui.host && a === ui.host) a = state.lastField && state.lastField.isConnected ? state.lastField : null;
    if (a && /^(IFRAME|FRAME)$/.test(a.tagName)) return { delegated: true };      // focus is inside a child frame
    let el = a, kind = '';
    if (!a || a === doc.body || a === doc.documentElement) {
      if (String(doc.designMode).toLowerCase() === 'on' && doc.body) { el = doc.body; kind = 'contenteditable'; }
      else return { editable: false };
    } else if (a.tagName === 'INPUT') kind = 'input';
    else if (a.tagName === 'TEXTAREA') kind = 'textarea';
    else if (a.tagName === 'SELECT') kind = 'select';
    else {
      const ce = a.closest && a.closest('[contenteditable]:not([contenteditable="false"])');
      if (!ce) return { editable: false };
      el = ce; kind = 'contenteditable';
    }
    // Explicit request or not, these are never filled.
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (['', 'text', 'search', 'url', 'email', 'tel', 'number'].indexOf(t) < 0) return { editable: false, blocked: 'type-' + t };
    }
    if (el.tagName === 'SELECT' && el.multiple) return { editable: false, blocked: 'multiple-select' };
    if (kind !== 'contenteditable' && el.disabled) return { editable: false, blocked: 'disabled' };
    if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.readOnly) return { editable: false, blocked: 'readonly' };
    if (DFA.detector.isSensitive(el)) return { editable: false, blocked: 'sensitive' };
    return { editable: true, el, kind };
  }

  /** action 'probe': is there a fillable focused field here?  action 'fill': fill it with opts.value. */
  function focusApi(opts) {
    opts = opts || {};
    const t = focusTarget();
    if (t.delegated) return { delegated: true };
    if (!t.editable) return { editable: false, blocked: t.blocked || '' };
    if (opts.action !== 'fill') return { editable: true, kind: t.kind };
    const signals = DFA.detector.getFieldSignals(t.el);
    const label = DFA.detector.getDisplayLabel(t.el, signals);
    const r = DFA.filler.fillField(t.el, t.kind, String(opts.value == null ? '' : opts.value), 'replace');
    lastResult.set(t.el, { status: r.status, reason: r.reason });
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
    return { editable: true, kind: t.kind, status: r.status, reason: r.reason || '', label, key: DFA.detector.fingerprintOf(t.el), loose: DFA.detector.looseKeyOf(t.el) };
  }

  /* ---------------- keyboard picker (Alt+Shift+K) ---------------- */
  // Drawn in a closed shadow root so the page's CSS cannot touch it and the field scanner never sees it.
  // The picker never takes focus: keys are read in the capture phase, so the field keeps the cursor and
  // filling works exactly like the popup's "Fill field" button.

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { --card:#fff; --ink:#15201d; --muted:#5a6763; --line:#dde4e1; --soft:#f4f7f6; --marker:#0c6b58; --marker-ink:#fff; --ok:#0c6b58; --danger:#b93427;
      font: 13px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; color: var(--ink); }
    @media (prefers-color-scheme: dark) {
      .wrap { --card:#18201e; --ink:#e9efed; --muted:#97a5a0; --line:#2b3633; --soft:#202a27; --marker:#62c9ad; --marker-ink:#06231c; --ok:#62c9ad; --danger:#ff8375; }
    }
    .picker { position: fixed; z-index: 2147483647; width: 304px; background: var(--card); border: 1px solid var(--line); border-radius: 10px;
      box-shadow: 0 1px 0 rgba(0,0,0,.04), 0 12px 32px -8px rgba(0,0,0,.28); overflow: hidden; display: flex; flex-direction: column;
      animation: in .14s cubic-bezier(.2,.7,.2,1); }
    @keyframes in { from { opacity: 0; transform: translateY(-4px); } }
    .head { padding: 10px 12px 8px; border-bottom: 1px solid var(--line); }
    .row1 { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .title { font-weight: 650; font-size: 12px; letter-spacing: .01em; }
    .field { margin-top: 2px; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    kbd { font: 600 10px/1 ui-monospace, "Cascadia Mono", Consolas, monospace; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px;
      padding: 2px 4px; color: var(--muted); background: var(--soft); }
    ul { list-style: none; margin: 0; padding: 4px; max-height: 248px; overflow-y: auto; flex: 1 1 auto; min-height: 0; }
    .head, .foot { flex: none; }
    li { display: grid; grid-template-columns: 20px 1fr auto; gap: 8px; align-items: center; padding: 7px 8px; border-radius: 6px; cursor: pointer; }
    li.on { background: var(--marker); color: var(--marker-ink); }
    li.on .val, li.on .num { color: var(--marker-ink); }
    .num { font: 600 11px/1 ui-monospace, "Cascadia Mono", Consolas, monospace; color: var(--muted); text-align: center; }
    .txt { min-width: 0; }
    .name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .val { color: var(--muted); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tag { font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--ok); }
    li.on .tag { color: var(--marker-ink); }
    .foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--line); background: var(--soft); }
    .rem { display: flex; align-items: center; gap: 7px; cursor: pointer; font-size: 12px; color: var(--ink); min-width: 0; }
    .rem-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .scope { all: unset; box-sizing: border-box; max-width: 150px; padding: 2px 7px; border: 1px solid var(--line); border-radius: 999px; background: var(--card);
      font: 600 11px/1.3 inherit; font-family: inherit; color: var(--ink); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .scope:hover { border-color: var(--muted); }
    .scope[aria-pressed="true"] { background: var(--marker); border-color: var(--marker); color: var(--marker-ink); }
    .scope:disabled { opacity: .45; cursor: default; }
    .scope:focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
    .rem span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .box { width: 14px; height: 14px; flex: none; border: 1.5px solid var(--muted); border-radius: 3px; display: grid; place-items: center; }
    .rem[aria-checked="true"] .box { background: var(--ink); border-color: var(--ink); }
    .rem[aria-checked="true"] .box::after { content: ""; width: 7px; height: 4px; border: solid var(--card); border-width: 0 0 1.6px 1.6px; transform: translateY(-1px) rotate(-45deg); }
    .keys { display: flex; gap: 3px; flex: none; }
    .hl { position: fixed; z-index: 2147483646; display: none; pointer-events: none; border: 2px solid var(--marker); border-radius: 8px;
      box-shadow: 0 0 0 4px rgba(12,107,88,.22); transition: all .06s linear; }
    .hl.set { display: block; border-color: var(--ink); box-shadow: 0 0 0 4px rgba(22,23,26,.18); }
    .tip { position: fixed; z-index: 2147483647; left: 50%; top: 14px; transform: translateX(-50%); display: flex; gap: 10px; align-items: center;
      background: var(--ink); color: var(--card); border-radius: 999px; padding: 8px 8px 8px 16px; font-size: 12.5px; box-shadow: 0 12px 32px -8px rgba(0,0,0,.35);
      animation: in .16s cubic-bezier(.2,.7,.2,1); white-space: nowrap; }
    .tip b { font-weight: 650; }
    .tip span { opacity: .7; }
    .tip button { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,.14); font-weight: 600; font-size: 12px; }
    .card { position: fixed; z-index: 2147483647; width: 328px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px;
      box-shadow: 0 1px 0 rgba(0,0,0,.04), 0 12px 32px -8px rgba(0,0,0,.28); animation: in .14s cubic-bezier(.2,.7,.2,1); }
    .card .btnname { font-size: 15px; font-weight: 650; letter-spacing: -.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card .tabs { padding: 4px 0; margin: 0 0 10px; max-height: 190px; border-block: 1px solid var(--line); }
    .card .tabs:empty { display: none; }
    .card .tabs li { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 4px 0; cursor: default; border-radius: 0; }
    .card .why { flex: none; font-size: 11.5px; color: var(--muted); }
    .card button.rem { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 12.5px; cursor: pointer; }
    .card button.rem:disabled { color: var(--muted); cursor: default; }
    .card button.rem:focus-visible { outline: 2px solid var(--marker); outline-offset: 3px; border-radius: 3px; }
    .card p { margin: 2px 0 10px; color: var(--muted); font-size: 12px; }
    .card .acts { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }
    .card .acts button { all: unset; cursor: pointer; padding: 6px 12px; border-radius: 7px; border: 1px solid var(--line); font-weight: 600; font-size: 12px; }
    .card .acts button.go { background: var(--marker); color: var(--marker-ink); border-color: var(--marker); }
    .card .acts button.go:disabled { opacity: .5; cursor: default; }
    .card .acts button:not(:disabled):hover { border-color: var(--ink); }
    .card .acts button:focus-visible { outline: 2px solid var(--marker); outline-offset: 1px; }
    .toast { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; max-width: 340px; display: flex; gap: 10px; align-items: flex-start;
      background: var(--ink); color: var(--card); border-radius: 8px; padding: 10px 12px; font-size: 12.5px;
      box-shadow: 0 12px 32px -8px rgba(0,0,0,.35); animation: in .16s cubic-bezier(.2,.7,.2,1); }
    .toast i { width: 8px; height: 8px; border-radius: 50%; flex: none; margin-top: 5px; background: #62c9ad; }
    .toast.err i { background: var(--danger); }
    @media (prefers-reduced-motion: reduce) { .picker, .toast { animation: none; } }
  `;

  const ui = { host: null, shadow: null, picker: null, toast: null, toastTimer: null, off: [], teach: null };

  function uiRoot() {
    if (ui.host && ui.host.isConnected) return ui.shadow;
    ui.host = root.document.createElement('dfa-assistant-ui');
    ui.shadow = ui.host.attachShadow({ mode: 'closed' });
    const style = root.document.createElement('style');
    style.textContent = UI_CSS;
    const wrap = root.document.createElement('div');
    wrap.className = 'wrap';
    ui.shadow.append(style, wrap);
    (root.document.body || root.document.documentElement).appendChild(ui.host);
    return ui.shadow;
  }
  const uiWrap = () => uiRoot().querySelector('.wrap');
  function mk(tag, cls, text) { const n = root.document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }

  function showToast(text, kind) {
    const wrap = uiWrap();
    if (ui.toast) ui.toast.remove();
    clearTimeout(ui.toastTimer);
    const t = mk('div', 'toast' + (kind === 'err' ? ' err' : ''));
    t.setAttribute('role', 'status');
    t.append(mk('i'), mk('span', '', text));
    wrap.appendChild(t);
    ui.toast = t;
    ui.toastTimer = setTimeout(() => { t.remove(); if (ui.toast === t) ui.toast = null; }, 3200);
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
  }

  function closePicker() {
    ui.off.forEach((fn) => fn());
    ui.off = [];
    if (ui.picker) { ui.picker.remove(); ui.picker = null; }
  }

  const BLOCKED_TEXT = {
    sensitive: 'That looks like a payment or security field. It is never filled.',
    readonly: 'That field is read-only.', disabled: 'That field is disabled.',
    'type-password': 'Password fields are never filled.', 'type-file': 'File fields are never filled.',
  };
  const NO_FOCUS_TEXT = 'Click inside a field first, then press the shortcut.';

  function isEmptyField(el, kind) {
    if (kind === 'select' || el.tagName === 'SELECT') return !el.value || el.selectedIndex <= 0;
    if (kind === 'contenteditable') return !String(el.textContent || '').trim();
    return !String(el.value || '').trim();
  }

  /**
   * The next field after `from` (page order) that is empty and that no rule or remembered field covers,
   * i.e. the next one you would have to pick by hand.
   */
  function nextUnknownField(from, hosts) {
    let fields = [];
    try { fields = DFA.detector.collectFields(root.document); } catch (e) { return null; }
    const compiled = DFA.matcher.compileRules(DFA.storage.rulesForHosts(state.rules, hosts));
    const remembered = rememberedMap({}, hosts);
    const fpCache = new Map();
    const start = fields.findIndex((x) => x.el === from);
    for (let i = start + 1; i < fields.length; i++) {
      const { el, kind } = fields[i];
      if (kind === 'contenteditable' && el === root.document.body) continue;
      if (!DFA.detector.isVisible(el) || DFA.detector.isSensitive(el)) continue;
      if (!isEmptyField(el, kind)) continue;
      let res = { kind: 'none' };
      try { res = resolveField(el, DFA.detector.getFieldSignals(el), compiled, remembered, fpCache); } catch (e) { /* treat as unknown */ }
      if (res.kind === 'none') return el;
    }
    return null;
  }

  /** Move the cursor to the next unknown field and open the picker there. Returns false when there is none. */
  function walkTo(from, hosts) {
    const next = nextUnknownField(from, hosts);
    if (!next) return false;
    try { next.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { /* ignore */ }
    try { next.focus({ preventScroll: true }); } catch (e) { return false; }
    if (deepActive(root.document) !== next) return false;
    state.walked = (state.walked || 0) + 1;
    openPicker({ walking: true });
    return true;
  }

  function openPicker(opts) {
    opts = opts || {};
    if (!opts.walking) state.walked = 0;
    if (ui.picker) { closePicker(); return { ok: true, closed: true }; }   // pressing the shortcut again closes it
    const t = focusTarget();
    if (!t.editable) { showToast(t.blocked ? (BLOCKED_TEXT[t.blocked] || 'That field is protected.') : NO_FOCUS_TEXT, 'err'); return { ok: false }; }

    const topHost = getTopHost();
    const hosts = [topHost, root.location.hostname];
    const rules = DFA.storage.rulesForHosts(state.rules, hosts);
    if (!rules.length) { showToast('No rules apply to this site yet. Add one from the assistant.', 'err'); return { ok: false }; }

    const signals = DFA.detector.getFieldSignals(t.el);
    const label = DFA.detector.getDisplayLabel(t.el, signals);
    let suggested = '', rememberedHere = false, rememberedHereAcross = false;
    try {
      const res = resolveField(t.el, signals, DFA.matcher.compileRules(rules), rememberedMap({}, hosts), new Map());
      if (res.kind === 'match') { suggested = res.match.rule.id; rememberedHere = res.match.method === 'remembered'; }
      rememberedHereAcross = rememberedHere && res.match.acrossSites;
    } catch (e) { /* no suggestion */ }

    let active = Math.max(0, rules.findIndex((r) => r.id === suggested));
    let remember = state.settings.rememberField !== false;
    const family = DFA.storage.familyOf(topHost);
    let across = !!(family && state.settings.rememberAcross);

    const box = mk('div', 'picker');
    box.setAttribute('role', 'listbox');
    box.setAttribute('aria-label', 'Choose a rule to fill this field');
    const head = mk('div', 'head');
    const row1 = mk('div', 'row1');
    const keys = mk('span', 'keys'); keys.append(mk('kbd', '', 'Tab'), mk('kbd', '', 'Esc'));
    keys.title = 'Tab skips to the next field without a rule, Esc stops';
    row1.append(mk('span', 'title', state.walked ? 'Next field · fill with' : 'Fill this field with'), keys);
    head.append(row1, mk('div', 'field', (/^Unlabelled/.test(label) ? 'Field without a name' : label) + (rememberedHere ? ' · remembered on this site' : '')));
    const list = mk('ul');
    rules.forEach((r, i) => {
      const li = mk('li');
      li.setAttribute('role', 'option');
      const txt = mk('div', 'txt');
      txt.append(mk('div', 'name', (r.terms && r.terms[0]) || r.nameText), mk('div', 'val', String(r.value).replace(/\s+/g, ' ')));
      li.append(mk('span', 'num', i < 9 ? String(i + 1) : '·'), txt, mk('span', 'tag', r.id === suggested ? (rememberedHere ? 'Saved' : 'Match') : ''));
      li.addEventListener('click', () => choose(i));
      li.addEventListener('mousemove', () => { if (active !== i) { active = i; paint(); } });
      list.appendChild(li);
    });
    const foot = mk('div', 'foot');
    const rem = mk('div', 'rem');
    rem.setAttribute('role', 'checkbox');
    const remText = mk('span', '');
    rem.append(mk('span', 'box'), remText);
    rem.addEventListener('click', () => {
      remember = !remember; paint();
      DFA.storage.setSettings({ rememberField: remember }).catch(() => {});
    });
    // "this site" / "every *.mn.co site": one pick then covers every sister site.
    const scopeBtn = mk('button', 'scope');
    scopeBtn.type = 'button';
    scopeBtn.title = family ? 'Switch between remembering for this site only and for every site ending in .' + family : '';
    scopeBtn.addEventListener('click', () => {
      across = !across; paint();
      DFA.storage.setSettings({ rememberAcross: across }).catch(() => {});
    });
    const hint = mk('span', 'keys'); hint.append(mk('kbd', '', '1–9'), mk('kbd', '', '↵'));
    const remRow = mk('div', 'rem-row'); remRow.append(rem);
    if (family) remRow.append(scopeBtn);
    foot.append(remRow, hint);
    box.append(head, list, foot);
    // Clicking inside the picker must not move the cursor out of the field.
    box.addEventListener('mousedown', (e) => e.preventDefault());

    function paint() {
      [...list.children].forEach((li, i) => { li.classList.toggle('on', i === active); li.setAttribute('aria-selected', String(i === active)); });
      const cur = list.children[active];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
      rem.setAttribute('aria-checked', String(remember));
      remText.textContent = 'Remember on';
      scopeBtn.textContent = across ? 'all *.' + family : (DFA.storage.normalizeDomain(topHost) || 'this site');
      scopeBtn.setAttribute('aria-pressed', String(across));
      scopeBtn.disabled = !remember;
      if (!family) remText.textContent = 'Remember on ' + (DFA.storage.normalizeDomain(topHost) || 'this site');
    }
    function place() {
      const r = t.el.getBoundingClientRect();
      const vw = root.innerWidth, vh = root.innerHeight, w = 304;
      box.style.maxHeight = '';
      const natural = box.offsetHeight || 200;
      const below = vh - r.bottom - 14, above = r.top - 14;
      // Prefer below the field; go above only when it fits better. Never cover the field: shrink the list instead.
      const putBelow = natural <= below || (natural > above && below >= 160) || below >= above;
      const room = Math.max(120, putBelow ? below : above);
      const h = Math.min(natural, room);
      if (h < natural) box.style.maxHeight = h + 'px';
      let top = putBelow ? r.bottom + 6 : r.top - h - 6;
      top = Math.max(8, Math.min(top, vh - h - 8));
      const left = Math.max(8, Math.min(r.left, vw - w - 8));
      box.style.top = top + 'px'; box.style.left = left + 'px';
    }
    function choose(i) {
      const rule = rules[i];
      closePicker();
      if (!rule) return;
      const out = focusApi({ action: 'fill', value: rule.value });
      const name = (rule.terms && rule.terms[0]) || rule.nameText;
      if (!out.editable) { showToast('The cursor left the field. Click back into it and try again.', 'err'); return; }
      const ok = out.status === 'filled' || out.status === 'replaced' || out.status === 'unchanged';
      if (!ok) { showToast('The site did not accept the value' + (out.reason ? ' (' + out.reason + ')' : '') + '.', 'err'); return; }
      let msg = (out.status === 'unchanged' ? 'Already set to ' : 'Filled with ') + name + '.';
      if (remember && out.key && (rule.id !== suggested || (across && rememberedHere && !rememberedHereAcross))) {
        DFA.storage.addFieldMapping(topHost, out.key, rule.id, out.label, { family: across, loose: out.loose }).catch(() => {});
        msg += across ? ' Remembered for every *.' + family + ' site.' : ' Remembered.';
      }
      // Keep going: jump to the next field that still has no rule, so a whole form is one key per field.
      if (walkTo(t.el, hosts)) { showToast(msg + ' Next field…'); return; }
      showToast(msg + (remember ? ' That was the last unknown field. "Fill all open tabs" now fills them on every tab of this site.' : ''));
    }
    function skip() {
      closePicker();
      if (!walkTo(t.el, hosts)) showToast('No more fields without a rule on this page.');
    }

    const onKey = (e) => {
      if (e.isComposing) return;
      const k = e.key;
      let handled = true;
      if (k === 'Escape') closePicker();
      else if (k === 'ArrowDown') { active = (active + 1) % rules.length; paint(); }
      else if (k === 'ArrowUp') { active = (active - 1 + rules.length) % rules.length; paint(); }
      else if (k === 'Enter') choose(active);
      else if (k === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) skip();
      else if (/^[1-9]$/.test(k) && !e.ctrlKey && !e.metaKey && !e.altKey) { const i = Number(k) - 1; if (i < rules.length) choose(i); }
      else handled = false;
      if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
      else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(k)) closePicker();   // any other key: get out of the way
    };
    const onDown = (e) => { if (!ui.host || !e.composedPath().includes(ui.host)) closePicker(); };
    const onBlur = () => setTimeout(() => {
      const a = deepActive(root.document);
      if (ui.picker && a !== t.el && !(t.el.contains && t.el.contains(a))) closePicker();
    }, 0);
    const onMove = () => place();
    root.addEventListener('keydown', onKey, true);
    root.addEventListener('mousedown', onDown, true);
    root.addEventListener('scroll', onMove, true);
    root.addEventListener('resize', onMove);
    t.el.addEventListener('blur', onBlur);
    ui.off.push(() => {
      root.removeEventListener('keydown', onKey, true);
      root.removeEventListener('mousedown', onDown, true);
      root.removeEventListener('scroll', onMove, true);
      root.removeEventListener('resize', onMove);
      t.el.removeEventListener('blur', onBlur);
    });

    uiWrap().appendChild(box);
    ui.picker = box;
    paint();
    place();
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
    return { ok: true };
  }

  /* ---------------- "then click this button" (Alt+Shift+J to teach it) ---------------- */
  // You show the extension a button once (Post, Submit…). After Fill all open tabs it clicks the button that looks
  // the same on each tab: same text or label. If it cannot tell which one, or the button is missing, it does nothing.

  const BTN_SEL = 'button, input[type="submit"], input[type="button"], [role="button"]';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  function isOwn(el) { return !!(ui.host && el && (el === ui.host || (el.getRootNode && el.getRootNode().host === ui.host))); }
  function buttonCandidates() {
    const out = [];
    const seen = new Set();
    (function walk(node) {
      node.querySelectorAll(BTN_SEL).forEach((el) => { if (!seen.has(el)) { seen.add(el); out.push(el); } });
      node.querySelectorAll('*').forEach((el) => { if (el.shadowRoot && el !== ui.host) walk(el.shadowRoot); });
    })(root.document);
    return out.filter((el) => !isOwn(el) && DFA.detector.isVisible(el));
  }
  function buttonText(el) {
    const raw = el.tagName === 'INPUT' ? el.value : (el.innerText != null ? el.innerText : el.textContent);
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  function buttonSig(el) {
    const N = DFA.storage.normText;
    const text = buttonText(el);
    const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
    return { tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || '').toLowerCase(), text: N(text), aria: N(aria), label: text || aria || 'Button' };
  }
  function buttonScore(el, sig) {
    if (sig.idOnly) return el.id === sig.id ? 4 : 0;
    const s = buttonSig(el);
    let sc = 0;
    if (sig.text && s.text === sig.text) sc = 3;
    else if (sig.aria && (s.aria === sig.aria || s.text === sig.aria)) sc = 2;
    else if (sig.text && s.aria === sig.text) sc = 2;
    else if (sig.id && [el.id, el.getAttribute('name')].some((v) => v && v.toLowerCase() === sig.id.toLowerCase())) sc = 2;
    if (!sc) return 0;
    if (s.tag === sig.tag) sc += 0.5;
    if (s.type === sig.type) sc += 0.25;
    return sc;
  }
  /** How deep the closest shared ancestor of a and b is: bigger means nearer (same form beats the page header). */
  function nearness(a, b) {
    if (!a || !b) return 0;
    const depth = new Map();
    let d = 0;
    for (let n = b; n; n = n.parentNode || n.host) depth.set(n, d++);
    let k = 0;
    for (let n = a; n; n = n.parentNode || n.host, k++) if (depth.has(n)) return 10000 - depth.get(n) - k;
    return 0;
  }
  /** The one button on this page that looks like the remembered one, or why there is none. */
  function findButton(sig) {
    const pool = buttonCandidates();
    if (sig.idOnly) {   // an id is explicit, so it may point at any visible element (some sites use a styled link or div)
      const el = root.document.getElementById(sig.id);
      if (el && !pool.includes(el) && DFA.detector.isVisible(el)) pool.push(el);
    }
    const scored = pool.map((el) => ({ el, sc: buttonScore(el, sig) })).filter((x) => x.sc >= 2);
    if (!scored.length) return { el: null, reason: 'not-found' };
    const mine = state.picked && scored.find((x) => x.el === state.picked);   // the very button you clicked on this page
    if (mine) return { el: mine.el, reason: '' };
    const top = Math.max(...scored.map((x) => x.sc));
    let best = scored.filter((x) => x.sc === top);
    if (best.length > 1 && state.lastFilled && state.lastFilled.isConnected) {
      best.forEach((x) => { x.near = nearness(x.el, state.lastFilled); });
      const n = Math.max(...best.map((x) => x.near));
      best = best.filter((x) => x.near === n);
    }
    if (best.length > 1) return { el: null, reason: 'ambiguous', count: best.length };
    return { el: best[0].el, reason: '' };
  }
  /** First of several signatures that is on the page. Look-alikes stop the search: a later name is not a safe substitute. */
  function findFirst(sigs) {
    for (const sig of sigs) { const b = findButton(sig); if (b.el || b.reason === 'ambiguous') return b; }
    return { el: null, reason: 'not-found' };
  }
  const isDisabledButton = (el) => !!el.disabled || el.getAttribute('aria-disabled') === 'true';

  /** probe: is the button here?  click: wait until it is enabled (sites enable Post after typing), then click once. */
  async function buttonApi(opts) {
    opts = opts || {};
    const sigs = opts.sigs || [opts.sig || {}];
    if (opts.action !== 'click') { const b = findFirst(sigs); return { found: !!b.el, reason: b.reason, label: b.el ? buttonText(b.el) : '', filledHere: !!state.lastFilled,
      disabled: !!(b.el && isDisabledButton(b.el)), pressed: state.clickedHref === root.location.href }; }
    if (state.clickedHref === root.location.href) return { clicked: false, reason: 'already-clicked' };
    const end = Date.now() + (opts.waitMs == null ? 4000 : opts.waitMs);
    let b;
    for (;;) {
      b = findFirst(sigs);
      if (b.el && !isDisabledButton(b.el)) break;
      if (Date.now() >= end) return { clicked: false, reason: b.el ? 'disabled' : b.reason };
      await wait(200);
    }
    state.clickedHref = root.location.href;   // once per page: running the fill again never posts twice
    const label = buttonText(b.el);
    b.el.click();
    return { clicked: true, label };
  }

  function endTeach() {
    if (!ui.teach) return;
    ui.teach.off.forEach((fn) => fn());
    ui.teach.nodes.forEach((n) => n.remove());
    ui.teach = null;
  }

  /** Teach mode: hover highlights buttons, a click picks one (the page never sees that click). */
  function teachButton() {
    if (ui.teach) { endTeach(); return { ok: true, closed: true }; }
    closePicker();
    const wrap = uiWrap();
    const hl = mk('div', 'hl');
    const tip = mk('div', 'tip');
    tip.setAttribute('role', 'status');
    const cancel = mk('button', '', 'Cancel');
    cancel.type = 'button';
    tip.append(mk('b', '', 'Click the button you want pressed'), mk('span', '', 'Nothing is sent yet'), cancel);
    wrap.append(hl, tip);
    ui.teach = { nodes: [hl, tip], off: [] };
    let picking = true;
    const pickFrom = (e) => {
      const path = e.composedPath();
      if (ui.host && path.includes(ui.host)) return null;
      for (const n of path) if (n && n.nodeType === 1 && n.matches && n.matches(BTN_SEL)) return n;
      return null;
    };
    const frame = (el) => {
      const r = el.getBoundingClientRect();
      Object.assign(hl.style, { display: 'block', left: (r.left - 4) + 'px', top: (r.top - 4) + 'px', width: (r.width + 8) + 'px', height: (r.height + 8) + 'px' });
    };
    const onMove = (e) => { if (!picking) return; const b = pickFrom(e); hovered = b; if (b) frame(b); else hl.style.display = 'none'; };
    let hovered = null;
    const block = (e) => {
      if (ui.host && e.composedPath().includes(ui.host)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      // Post buttons are often disabled until you type, and Chrome sends no click to a disabled button: pick on press.
      if (e.type === 'pointerdown' && e.button === 0) onClick(e);
    };
    const onClick = (e) => {
      if (ui.host && e.composedPath().includes(ui.host)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (!picking) return;
      const b = pickFrom(e) || hovered;
      if (!b) { showToast('That is not a button. Click a button such as Post or Submit, or press Esc.', 'err'); return; }
      picking = false;
      frame(b); hl.classList.add('set');
      tip.remove();
      confirmButton(b);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); endTeach(); } };
    root.addEventListener('mousemove', onMove, true);
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick', 'dblclick'].forEach((t) => root.addEventListener(t, block, true));
    root.addEventListener('click', onClick, true);
    root.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', endTeach);
    ui.teach.off.push(() => {
      root.removeEventListener('mousemove', onMove, true);
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick', 'dblclick'].forEach((t) => root.removeEventListener(t, block, true));
      root.removeEventListener('click', onClick, true);
      root.removeEventListener('keydown', onKey, true);
    });
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
    return { ok: true };
  }

  const SCAN_TEXT = { ready: '', disabled: 'greyed out', pressed: 'already pressed', ambiguous: 'several alike', asleep: 'asleep, checked when pressed' };

  /** After a pick: show which other open tabs have the same button, and press it on the ones you keep ticked. */
  function confirmButton(btn) {
    state.picked = btn;
    const topHost = getTopHost();
    const site = DFA.storage.normalizeDomain(topHost) || 'this site';
    const family = DFA.storage.familyOf(topHost);
    const sig = buttonSig(btn);
    if (!sig.text && !sig.aria && btn.id) { sig.id = btn.id; sig.idOnly = true; sig.label = '#' + btn.id; }
    const known = !!(sig.text || sig.aria || sig.id);

    const card = mk('div', 'card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Press this button');
    const name = mk('div', 'btnname', sig.label); name.title = sig.label;
    const sum = mk('p', 'sum', known ? 'Checking your open tabs…' : 'This button has no text, label or id, so it cannot be found again.');
    sum.setAttribute('role', 'status');
    const list = mk('ul', 'tabs');
    card.append(name, sum, list);

    // "also press it after every fill", and where
    let remember = known && state.settings.rememberButton !== false;
    const scopes = family ? ['any', 'family', 'site'] : ['any', 'site'];
    let scope = scopes.includes(state.settings.buttonScope) ? state.settings.buttonScope : 'any';
    const row = mk('div', 'rem-row');
    const rem = mk('button', 'rem'); rem.type = 'button';
    rem.setAttribute('role', 'checkbox');
    rem.append(mk('span', 'box'), mk('span', '', 'Press after every fill on'));
    const scopeBtn = mk('button', 'scope'); scopeBtn.type = 'button';
    scopeBtn.title = 'Click to change where it applies';
    row.append(rem, scopeBtn);
    if (known) card.append(row);

    const acts = mk('div', 'acts');
    const no = mk('button', '', 'Cancel'); no.type = 'button';
    const save = mk('button', '', 'Save only'); save.type = 'button';
    const go = mk('button', 'go', 'Press'); go.type = 'button';
    acts.append(no, save, go);
    card.append(acts);

    const targets = new Set();
    let scanned = false;
    function paint() {
      rem.setAttribute('aria-checked', String(remember));
      scopeBtn.textContent = scope === 'any' ? 'every site' : scope === 'family' ? 'all *.' + family : site;
      scopeBtn.disabled = !remember;
      const n = targets.size;
      save.style.display = remember && n ? '' : 'none';
      go.style.display = n || remember ? '' : 'none';
      go.textContent = n ? 'Press on ' + n + ' tab' + (n === 1 ? '' : 's') : 'Save';
      go.disabled = !scanned;
    }
    function place() {
      const r = btn.getBoundingClientRect();
      const h = card.offsetHeight || 220;
      const below = r.bottom + 10;
      card.style.top = Math.max(8, below + h < root.innerHeight ? below : Math.min(r.top - h - 10, root.innerHeight - h - 8)) + 'px';
      card.style.left = Math.max(8, Math.min(r.left, root.innerWidth - 336)) + 'px';
    }
    async function store() {
      DFA.storage.setSettings({ rememberButton: remember, buttonScope: scope }).catch(() => {});
      if (!remember) return;
      if (scope === 'any') await DFA.storage.addButtonName(sig);
      else await DFA.storage.setButton(topHost, sig, { family: scope === 'family' });
    }
    const where = () => (scope === 'any' ? 'every site' : scope === 'family' ? 'every *.' + family + ' site' : site);
    rem.addEventListener('click', () => { remember = !remember; paint(); });
    scopeBtn.addEventListener('click', () => { scope = scopes[(scopes.indexOf(scope) + 1) % scopes.length]; paint(); });
    no.addEventListener('click', endTeach);
    const saveOnly = async () => {
      try { await store(); endTeach(); showToast('Saved. After each fill, "' + sig.label + '" is pressed on ' + where() + '.'); }
      catch (e) { showToast(String(e && e.message || e), 'err'); }
    };
    save.addEventListener('click', saveOnly);
    go.addEventListener('click', async () => {
      if (!targets.size) { saveOnly(); return; }
      if (go.disabled) return;
      go.disabled = true;
      const tabIds = [...targets];
      let note = '';
      try { await store(); } catch (e) { note = ' ' + String(e && e.message || e); }
      endTeach();     // must come before the press: teach mode swallows every click on this page
      showToast('Pressing "' + sig.label + '" on ' + tabIds.length + ' tab' + (tabIds.length === 1 ? '' : 's') + '…' + note);
      try {
        const res = await root.chrome.runtime.sendMessage({ type: 'DFA_PRESS_BUTTONS', sigs: [sig], tabIds });
        if (!res || !res.ok) { showToast((res && res.error) || 'The extension did not respond.', 'err'); return; }
        showToast('Pressed "' + sig.label + '" on ' + res.clicked + ' of ' + res.total + ' tabs.', res.clicked === res.total ? '' : 'err');
      } catch (e) { /* this page is navigating away after the press */ }
    });

    uiWrap().appendChild(card);
    ui.teach.nodes.push(card);
    paint(); place();

    (async () => {
      let res = null;
      if (known) { try { res = await root.chrome.runtime.sendMessage({ type: 'DFA_SCAN_BUTTONS', sigs: [sig] }); } catch (e) { /* reported below */ } }
      if (!card.isConnected) return;
      scanned = true;
      if (known && (!res || !res.ok)) sum.textContent = 'Could not check the other tabs. You can still save the button.';
      if (res && res.ok) {
        const found = res.tabs.filter((t) => SCAN_TEXT[t.state] != null).sort((a, b) => b.self - a.self);
        const others = found.filter((t) => !t.self && t.state !== 'asleep').length, all = res.tabs.filter((t) => !t.self).length;
        sum.textContent = !all ? 'No other websites are open.' : 'Same button on ' + others + ' of ' + all + ' other open tab' + (all === 1 ? '' : 's') + '.';
        found.forEach((t) => {
          const li = mk('li');
          const b = mk('button', 'rem'); b.type = 'button';
          b.setAttribute('role', 'checkbox');
          const ready = t.state === 'ready' || t.state === 'asleep';
          if (ready) targets.add(t.tabId);
          b.disabled = !ready;
          b.setAttribute('aria-checked', String(ready));
          b.append(mk('span', 'box'), mk('span', '', t.self ? 'This page' : t.host));
          b.title = t.title || t.host;
          b.addEventListener('click', () => {
            if (targets.has(t.tabId)) targets.delete(t.tabId); else targets.add(t.tabId);
            b.setAttribute('aria-checked', String(targets.has(t.tabId))); paint();
          });
          li.append(b, mk('span', 'why', SCAN_TEXT[t.state]));
          list.appendChild(li);
        });
      }
      paint(); place();
      if (go.style.display !== 'none') go.focus(); else no.focus();
    })();
  }

  /* ---------------- pinned panel (view mode "Pinned on page") ---------------- */
  // A floating copy of the assistant drawn over the website itself, so clicking the page never hides it.
  // Only the top frame draws it. Open/minimised/position live in storage, so every tab shows the same state.

  const OVERLAY_CSS = `
    .ov { position: fixed; z-index: 2147483646; width: 400px; display: flex; flex-direction: column; background: var(--card);
      border: 1px solid var(--line); border-radius: 12px; overflow: hidden;
      box-shadow: 0 1px 0 rgba(0,0,0,.05), 0 24px 56px -18px rgba(0,0,0,.42); animation: in .16s cubic-bezier(.2,.7,.2,1); }
    .ov.dragging { user-select: none; box-shadow: 0 1px 0 rgba(0,0,0,.05), 0 32px 64px -18px rgba(0,0,0,.5); }
    .ov.dragging iframe { pointer-events: none; }
    .bar { flex: none; display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 6px 0 10px; background: #12332b; color: #f4f7f6; cursor: grab; border-bottom: 1px solid rgba(255,255,255,.08); }
    .bar:active { cursor: grabbing; }
    .grip { width: 10px; height: 14px; flex: none; opacity: .55;
      background-image: radial-gradient(currentColor 1.1px, transparent 1.3px); background-size: 5px 5px; }
    .bar b { font-size: 12px; font-weight: 650; letter-spacing: .01em; flex: 1; }
    .bar b i { font-style: normal; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #62c9ad; margin-right: 7px; vertical-align: 1px; }
    .ibtn { width: 26px; height: 24px; display: grid; place-items: center; border: 0; border-radius: 6px; background: transparent; color: inherit; cursor: pointer; opacity: .8; }
    .ibtn:hover { opacity: 1; background: rgba(255,255,255,.14); }
    .ibtn:focus-visible { outline: 2px solid var(--marker); outline-offset: 1px; }
    .ibtn svg, .pill svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
    iframe { display: block; width: 100%; flex: 1; border: 0; background: var(--card); color-scheme: normal; }
    .pill { position: fixed; z-index: 2147483646; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px 0 12px;
      border: 1px solid rgba(255,255,255,.12); border-radius: 999px; background: #12332b; color: #f4f7f6; cursor: pointer;
      font: 600 12.5px/1 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; box-shadow: 0 12px 28px -10px rgba(0,0,0,.45);
      animation: in .16s cubic-bezier(.2,.7,.2,1); transition: transform .12s cubic-bezier(.2,.7,.2,1); }
    .pill:hover { transform: translateY(-2px); }
    .pill:focus-visible { outline: 2px solid var(--marker); outline-offset: 2px; }
    .pill i { width: 8px; height: 8px; border-radius: 50%; background: #62c9ad; }
    @media (prefers-reduced-motion: reduce) { .ov, .pill { animation: none; transition: none; } }
  `;

  const ov = { state: null, el: null, saveTimer: null, watch: null };
  const OV_W = 400;

  function isTopFrame() { try { return root.top === root; } catch (e) { return false; } }

  function ovSave(patch) {
    ov.state = Object.assign({}, ov.state || {}, patch);
    clearTimeout(ov.saveTimer);
    ov.saveTimer = setTimeout(() => {
      try { Promise.resolve(root.chrome.storage.local.set({ [DFA.storage.KEYS.OVERLAY]: ov.state })).catch(() => teardown()); }
      catch (e) { teardown(); }
    }, 120);
  }

  function svgIcon(d) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = root.document.createElementNS(ns, 'svg'); s.setAttribute('viewBox', '0 0 16 16'); s.setAttribute('aria-hidden', 'true');
    const p = root.document.createElementNS(ns, 'path'); p.setAttribute('d', d); s.appendChild(p);
    return s;
  }

  function ovRemove() { if (ov.el) { ov.el.remove(); ov.el = null; } }

  function ovRender() {
    if (!isTopFrame()) return;
    if (state.dead) { ovRemove(); return; }
    const s = ov.state || {};
    const want = s.open ? (s.minimized ? 'pill' : 'panel') : '';
    if (ov.el && ov.el.dataset.kind === want) { if (want === 'panel') ovPlace(); return; }
    ovRemove();
    if (!want) return;
    const wrap = uiWrap();
    if (!wrap.querySelector('style[data-ov]')) { const st = mk('style'); st.dataset.ov = '1'; st.textContent = OVERLAY_CSS; wrap.prepend(st); }

    if (want === 'pill') {
      const pill = mk('button', 'pill');
      pill.type = 'button';
      pill.dataset.kind = 'pill';
      pill.title = 'Open Form Assistant';
      pill.append(mk('i'), mk('span', '', 'Form Assistant'), svgIcon('M4 10l4-4 4 4'));
      pill.addEventListener('click', () => { if (!stillAlive()) return; ovSave({ minimized: false }); ovRender(); });
      wrap.appendChild(pill);
      ov.el = pill;
      return;
    }

    const box = mk('div', 'ov');
    box.dataset.kind = 'panel';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Form Assistant');
    const bar = mk('div', 'bar');
    const title = mk('b'); title.append(mk('i'), root.document.createTextNode('Form Assistant'));
    const min = mk('button', 'ibtn'); min.type = 'button'; min.title = 'Minimise'; min.setAttribute('aria-label', 'Minimise'); min.appendChild(svgIcon('M3.5 8.5h9'));
    const close = mk('button', 'ibtn'); close.type = 'button'; close.title = 'Close (click the toolbar icon to bring it back)'; close.setAttribute('aria-label', 'Close'); close.appendChild(svgIcon('M4 4l8 8M12 4l-8 8'));
    bar.append(mk('span', 'grip'), title, min, close);
    const frame = mk('iframe');
    frame.title = 'Form Assistant';
    frame.src = root.chrome.runtime.getURL('popup.html?view=overlay');
    frame.setAttribute('allow', 'clipboard-write');
    box.append(bar, frame);
    min.addEventListener('click', () => { if (!stillAlive()) return; ovSave({ minimized: true }); ovRender(); });
    close.addEventListener('click', () => { if (!stillAlive()) return; ovSave({ open: false }); ovRender(); });

    // drag by the title bar; position is kept as distance from the top-right corner so it survives window resizes
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.ibtn')) return;
      e.preventDefault();
      const r = box.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      box.classList.add('dragging');
      bar.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const vw = root.innerWidth, vh = root.innerHeight;
        const left = Math.max(8, Math.min(ev.clientX - dx, vw - OV_W - 8));
        const top = Math.max(8, Math.min(ev.clientY - dy, vh - 60));
        box.style.left = left + 'px'; box.style.top = top + 'px';
      };
      const up = () => {
        bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); bar.removeEventListener('pointercancel', up);
        box.classList.remove('dragging');
        const rr = box.getBoundingClientRect();
        ovSave({ right: Math.round(root.innerWidth - rr.right), top: Math.round(rr.top) });
      };
      bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', up); bar.addEventListener('pointercancel', up);
    });

    wrap.appendChild(box);
    ov.el = box;
    ovPlace();
    if (state.observer) { try { state.observer.takeRecords(); } catch (e) { /* ignore */ } }
  }

  function ovPlace() {
    if (!ov.el || ov.el.dataset.kind !== 'panel') return;
    const s = ov.state || {};
    const vw = root.innerWidth, vh = root.innerHeight;
    const h = Math.max(320, Math.min(720, vh - 32));
    const right = Math.max(8, Math.min(s.right == null ? 16 : s.right, vw - OV_W - 8));
    const top = Math.max(8, Math.min(s.top == null ? 16 : s.top, vh - Math.min(h, vh - 16) - 8));
    ov.el.style.height = Math.min(h, vh - 16) + 'px';
    ov.el.style.left = Math.max(8, vw - OV_W - right) + 'px';
    ov.el.style.top = top + 'px';
  }


  async function initOverlay() {
    if (!isTopFrame()) return;
    try {
      const K = DFA.storage.KEYS.OVERLAY;
      const got = await root.chrome.storage.local.get(K);
      ov.state = got[K] || null;
      ovRender();
      root.chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[K] || state.dead) return;
        ov.state = changes[K].newValue || null;
        ovRender();
      });
      root.addEventListener('resize', ovPlace);
      // Notice an extension reload even when nobody clicks, so a dead panel does not linger on the page.
      ov.watch = setInterval(() => { if (ov.el && !extensionAlive()) teardown(); }, 2000);
    } catch (e) { /* storage unavailable */ }
  }

  function onMessage(msg, sender, sendResponse) {
    if (!msg || state.dead) return false;
    if (msg.type === 'DFA_PICKER') { sendResponse(openPicker()); return false; }
    if (msg.type === 'DFA_TEACH_BUTTON') { sendResponse(teachButton()); return false; }
    if (msg.type === 'DFA_TOAST') {
      sendResponse({ ok: true });
      showToast(msg.code === 'blocked' ? (BLOCKED_TEXT[msg.blocked] || 'That field is protected.') : NO_FOCUS_TEXT, 'err');
      return false;
    }
    return false;
  }

  /* ---------------- automatic filling ---------------- */

  function extensionAlive() {
    try { return !!(root.chrome && root.chrome.runtime && root.chrome.runtime.id); } catch (e) { return false; }
  }

  function teardown() {
    state.dead = true;
    if (state.observer) state.observer.disconnect();
    clearTimeout(state.timer);
    clearInterval(ov.watch);
    // take the picker and the pinned panel off the page: their buttons would no longer do anything
    try { closePicker(); endTeach(); } catch (e) { /* ignore */ }
    try { if (ui.host) ui.host.remove(); } catch (e) { /* ignore */ }
    ui.host = null; ui.shadow = null; ui.picker = null; ui.toast = null;
    ov.el = null;
  }
  /** Call before acting on a click: if the extension was reloaded, clean up instead of failing silently. */
  function stillAlive() {
    if (!state.dead && extensionAlive()) return true;
    teardown();
    return false;
  }

  function scheduleScan(delay) {
    if (state.dead) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(autoScan, delay == null ? cfg.debounceMs : delay);
  }

  function autoScan() {
    if (state.dead) return;
    if (!extensionAlive()) { teardown(); return; }   // extension was reloaded/updated: this script is orphaned
    if (!state.settings.autoFill) return;
    const now = Date.now();
    state.runs = state.runs.filter((t) => now - t < 10000);
    if (state.runs.length >= cfg.maxRunsPer10s) { scheduleScan(5000); return; }  // loop guard
    state.runs.push(now);
    try { runFill({ mode: 'auto', rules: state.rules }); } catch (e) { /* never break the page */ }
  }

  function startObserver() {
    if (state.observer || !root.MutationObserver || !root.document.documentElement) return;
    state.observer = new root.MutationObserver(() => scheduleScan());
    state.observer.observe(root.document.documentElement, {
      childList: true, subtree: true,
      attributes: true, attributeFilter: ['style', 'class', 'hidden', 'disabled'],
    });
  }

  async function initAuto() {
    try {
      if (!extensionAlive()) return;
      state.rules = await DFA.storage.getRules();
      state.fieldmap = await DFA.storage.getFieldMap();
      state.settings = await DFA.storage.getSettings();
      root.chrome.storage.onChanged.addListener((changes, area) => {
        try {
          if (area !== 'local' || state.dead) return;
          const K = DFA.storage.KEYS;
          if (changes[K.RULES]) { state.rules = changes[K.RULES].newValue || []; scheduleScan(cfg.ruleChangeDelayMs); }
          if (changes[K.FIELDMAP]) { state.fieldmap = changes[K.FIELDMAP].newValue || {}; scheduleScan(cfg.ruleChangeDelayMs); }
          if (changes[K.SETTINGS]) {
            state.settings = Object.assign({}, DFA.storage.DEFAULT_SETTINGS, changes[K.SETTINGS].newValue || {});
            if (state.settings.autoFill) scheduleScan(100);
          }
        } catch (e) { /* context invalidated */ }
      });
      startObserver();
      root.document.addEventListener('focusin', () => {
        const a = deepActive(root.document);
        if (a && a !== root.document.body && !(ui.host && a === ui.host)) state.lastField = a;
      }, true);
      initOverlay();
      try { root.chrome.runtime.onMessage.addListener(onMessage); } catch (e) { /* no messaging in this context */ }
      root.addEventListener('popstate', () => scheduleScan());
      root.addEventListener('hashchange', () => scheduleScan());
      root.addEventListener('load', () => scheduleScan(300));
      scheduleScan(0);
    } catch (e) { /* storage unavailable (e.g. extension context gone) */ }
  }

  root.__DFA_RUN__ = runFill;
  root.__DFA_FOCUS__ = focusApi;
  root.__DFA_DIAG__ = diagnose;
  root.__DFA_MSG__ = onMessage;
  root.__DFA_BTN__ = buttonApi;     // isolated world only; used by the tests
  DFA.engine = { runFill, state, autoScan, getTopHost };
  initAuto();
})(typeof globalThis !== 'undefined' ? globalThis : this);
