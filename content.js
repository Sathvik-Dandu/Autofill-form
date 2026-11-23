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

  if (root.__DFA_LOADED__) return;          // guard: never attach listeners/observers twice
  root.__DFA_LOADED__ = true;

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
      const rid = remembered.get(DFA.detector.fingerprintOf(el, fpCache));
      const c = rid && compiled.find((x) => x.rule.id === rid);
      if (c) {
        return { kind: 'match', match: { rule: c.rule, score: 1000, tier: 'exact', method: 'remembered', methodLabel: 'Field you assigned',
          explanation: 'You told the extension to use this rule for this field.', term: c.rule.nameText, fieldText: '', source: 'remembered' } };
      }
    }
    return DFA.matcher.resolve(signals, compiled);
  }
  function rememberedMap(opts, hosts) {
    const list = Array.isArray(opts.fieldmap) ? opts.fieldmap : DFA.storage.mapForHosts(state.fieldmap, hosts);
    return new Map(list.map((x) => [x.key, x.ruleId]));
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
    const a = deepActive(doc);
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
    return { editable: true, kind: t.kind, status: r.status, reason: r.reason || '', label, key: DFA.detector.fingerprintOf(t.el) };
  }

  /* ---------------- keyboard picker (Alt+Shift+K) ---------------- */
  // Drawn in a closed shadow root so the page's CSS cannot touch it and the field scanner never sees it.
  // The picker never takes focus: keys are read in the capture phase, so the field keeps the cursor and
  // filling works exactly like the popup's "Fill field" button.

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { --card:#fff; --ink:#16171a; --muted:#66686e; --line:#e2e2dd; --soft:#f3f3f0; --marker:#ffd84d; --marker-ink:#2a2300; --ok:#2f7d4f; --danger:#c8372d;
      font: 13px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; color: var(--ink); }
    @media (prefers-color-scheme: dark) {
      .wrap { --card:#1a1b1e; --ink:#ededea; --muted:#9a9ca2; --line:#2b2d31; --soft:#232428; --marker:#f5cf45; --marker-ink:#231d00; --ok:#5cc08a; --danger:#ff6b5e; }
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
    .rem span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .box { width: 14px; height: 14px; flex: none; border: 1.5px solid var(--muted); border-radius: 3px; display: grid; place-items: center; }
    .rem[aria-checked="true"] .box { background: var(--ink); border-color: var(--ink); }
    .rem[aria-checked="true"] .box::after { content: ""; width: 7px; height: 4px; border: solid var(--card); border-width: 0 0 1.6px 1.6px; transform: translateY(-1px) rotate(-45deg); }
    .keys { display: flex; gap: 3px; flex: none; }
    .toast { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; max-width: 340px; display: flex; gap: 10px; align-items: flex-start;
      background: var(--ink); color: var(--card); border-radius: 8px; padding: 10px 12px; font-size: 12.5px;
      box-shadow: 0 12px 32px -8px rgba(0,0,0,.35); animation: in .16s cubic-bezier(.2,.7,.2,1); }
    .toast i { width: 8px; height: 8px; border-radius: 50%; flex: none; margin-top: 5px; background: var(--marker); }
    .toast.err i { background: var(--danger); }
    @media (prefers-reduced-motion: reduce) { .picker, .toast { animation: none; } }
  `;

  const ui = { host: null, shadow: null, picker: null, toast: null, toastTimer: null, off: [] };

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

  function openPicker() {
    if (ui.picker) { closePicker(); return { ok: true, closed: true }; }   // pressing the shortcut again closes it
    const t = focusTarget();
    if (!t.editable) { showToast(t.blocked ? (BLOCKED_TEXT[t.blocked] || 'That field is protected.') : NO_FOCUS_TEXT, 'err'); return { ok: false }; }

    const topHost = getTopHost();
    const hosts = [topHost, root.location.hostname];
    const rules = DFA.storage.rulesForHosts(state.rules, hosts);
    if (!rules.length) { showToast('No rules apply to this site yet. Add one from the assistant.', 'err'); return { ok: false }; }

    const signals = DFA.detector.getFieldSignals(t.el);
    const label = DFA.detector.getDisplayLabel(t.el, signals);
    let suggested = '';
    try {
      const res = resolveField(t.el, signals, DFA.matcher.compileRules(rules), rememberedMap({}, hosts), new Map());
      if (res.kind === 'match') suggested = res.match.rule.id;
    } catch (e) { /* no suggestion */ }

    let active = Math.max(0, rules.findIndex((r) => r.id === suggested));
    let remember = state.settings.rememberField !== false;

    const box = mk('div', 'picker');
    box.setAttribute('role', 'listbox');
    box.setAttribute('aria-label', 'Choose a rule to fill this field');
    const head = mk('div', 'head');
    const row1 = mk('div', 'row1');
    const keys = mk('span', 'keys'); keys.append(mk('kbd', '', 'Esc'));
    row1.append(mk('span', 'title', 'Fill this field with'), keys);
    head.append(row1, mk('div', 'field', /^Unlabelled/.test(label) ? 'Field without a name' : label));
    const list = mk('ul');
    rules.forEach((r, i) => {
      const li = mk('li');
      li.setAttribute('role', 'option');
      const txt = mk('div', 'txt');
      txt.append(mk('div', 'name', (r.terms && r.terms[0]) || r.nameText), mk('div', 'val', String(r.value).replace(/\s+/g, ' ')));
      li.append(mk('span', 'num', i < 9 ? String(i + 1) : '·'), txt, mk('span', 'tag', r.id === suggested ? 'Match' : ''));
      li.addEventListener('click', () => choose(i));
      li.addEventListener('mousemove', () => { if (active !== i) { active = i; paint(); } });
      list.appendChild(li);
    });
    const foot = mk('div', 'foot');
    const rem = mk('div', 'rem');
    rem.setAttribute('role', 'checkbox');
    rem.append(mk('span', 'box'), mk('span', '', 'Remember on ' + (DFA.storage.normalizeDomain(topHost) || 'this site')));
    rem.addEventListener('click', () => {
      remember = !remember; paint();
      DFA.storage.setSettings({ rememberField: remember }).catch(() => {});
    });
    const hint = mk('span', 'keys'); hint.append(mk('kbd', '', '1–9'), mk('kbd', '', '↵'));
    foot.append(rem, hint);
    box.append(head, list, foot);
    // Clicking inside the picker must not move the cursor out of the field.
    box.addEventListener('mousedown', (e) => e.preventDefault());

    function paint() {
      [...list.children].forEach((li, i) => { li.classList.toggle('on', i === active); li.setAttribute('aria-selected', String(i === active)); });
      const cur = list.children[active];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
      rem.setAttribute('aria-checked', String(remember));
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
      if (remember && out.key && rule.id !== suggested) {
        DFA.storage.addFieldMapping(topHost, out.key, rule.id, out.label).catch(() => {});
        msg += ' Remembered for next time.';
      }
      showToast(msg);
    }

    const onKey = (e) => {
      if (e.isComposing) return;
      const k = e.key;
      let handled = true;
      if (k === 'Escape') closePicker();
      else if (k === 'ArrowDown') { active = (active + 1) % rules.length; paint(); }
      else if (k === 'ArrowUp') { active = (active - 1 + rules.length) % rules.length; paint(); }
      else if (k === 'Enter') choose(active);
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

  function onMessage(msg, sender, sendResponse) {
    if (!msg || state.dead) return false;
    if (msg.type === 'DFA_PICKER') { sendResponse(openPicker()); return false; }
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
  root.__DFA_MSG__ = onMessage;     // isolated world only; used by the tests
  DFA.engine = { runFill, state, autoScan, getTopHost };
  initAuto();
})(typeof globalThis !== 'undefined' ? globalThis : this);
