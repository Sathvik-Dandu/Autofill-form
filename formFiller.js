/**
 * formFiller.js — writes values into fields the way a user's "select all + paste" would,
 * in a way modern frameworks (React / Vue / Angular) notice.
 *
 * Text inputs & textareas : focus -> select all -> NATIVE prototype value setter -> input + change events.
 *   (The native setter bypasses React's per-element value tracker, so React sees a real change.)
 * Selects                 : exact match on option value or visible text -> native setter -> input + change.
 * contenteditable         : select contents -> document.execCommand('insertText') when it works,
 *                           otherwise rebuild the text nodes and dispatch an input event.
 *
 * Modes:
 *   'replace' : explicit user action (bulk button). Existing text is replaced.
 *   'auto'    : background detection. Only EMPTY fields are filled, the focused field is never touched,
 *               and a field the user cleared after we filled it is left alone.
 *
 * Returns { status: 'filled'|'replaced'|'unchanged'|'skipped'|'failed', reason? }.
 */
(function (root) {
  'use strict';

  const matcher = () => root.DFA.matcher;
  // Remembers fields we have written to (so auto mode never fights a user who cleared a field).
  const touched = new WeakMap();

  function winOf(el) { return (el.ownerDocument && el.ownerDocument.defaultView) || root; }

  function deepActive(doc) {
    let a = doc.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function nativeSetValue(el, v) {
    const w = winOf(el);
    let proto;
    if (el instanceof w.HTMLTextAreaElement) proto = w.HTMLTextAreaElement.prototype;
    else if (el instanceof w.HTMLSelectElement) proto = w.HTMLSelectElement.prototype;
    else proto = w.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, v); else el.value = v;
  }

  function fireInputAndChange(el, data) {
    const w = winOf(el);
    let inputEvent;
    try {
      inputEvent = new w.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: data });
    } catch (e) {
      inputEvent = new w.Event('input', { bubbles: true, composed: true });
    }
    el.dispatchEvent(inputEvent);
    el.dispatchEvent(new w.Event('change', { bubbles: true }));
  }

  const crlf = (s) => String(s).replace(/\r\n?/g, '\n');
  const squash = (s) => crlf(s).replace(/\s+/g, ' ').trim();

  /** The value the browser will actually keep for this control after its sanitisation rules. */
  function expectedTextValue(el, value) {
    if (el.tagName === 'TEXTAREA') return crlf(value);
    let v = crlf(value).replace(/\n+/g, ' ');           // single-line inputs drop newlines
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'url' || type === 'email' || type === 'tel' || type === 'number') v = v.trim();
    return v;
  }

  /* ---------- <input> / <textarea> ---------- */

  function fillTextControl(el, value, mode) {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'number' && !/^-?\d+(\.\d+)?$/.test(String(value).trim())) {
      return { status: 'skipped', reason: 'value-not-numeric' };
    }
    const expected = expectedTextValue(el, value);
    const current = el.value;

    if (current === expected) { touched.set(el, true); return { status: 'unchanged' }; }
    const hadContent = current.trim() !== '';

    if (mode === 'auto') {
      if (hadContent) return { status: 'skipped', reason: 'has-content' };
      if (deepActive(el.ownerDocument) === el) return { status: 'skipped', reason: 'focused' };
      if (touched.has(el)) return { status: 'skipped', reason: 'user-cleared' };
    }

    const doc = el.ownerDocument;
    const prev = deepActive(doc);
    if (mode === 'replace') {
      try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      try { el.select(); } catch (e) { /* ignore: acts like Ctrl+A where supported */ }
    }
    try {
      nativeSetValue(el, expected);
      fireInputAndChange(el, expected);
    } finally {
      if (mode === 'replace') {
        try { if (prev !== el) { el.blur(); if (prev && prev.focus) prev.focus({ preventScroll: true }); } } catch (e) { /* ignore */ }
      }
    }
    touched.set(el, true);
    if (el.value !== expected) return { status: 'failed', reason: 'field-rejected-value' };
    return { status: hadContent ? 'replaced' : 'filled' };
  }

  /* ---------- <select> ---------- */

  function isSelectEmpty(sel) {
    const opt = sel.options[sel.selectedIndex];
    if (!opt) return true;
    if (opt.value === '' || opt.disabled || opt.hidden) return true;
    return sel.selectedIndex === 0 && /^\s*(-+|select|choose|please|pick)\b/i.test(opt.textContent || '');
  }

  function fillSelect(el, value, mode) {
    const option = matcher().findOption(el.options, value);
    if (!option) return { status: 'skipped', reason: 'no-matching-option' };
    if (el.options[el.selectedIndex] === option) { touched.set(el, true); return { status: 'unchanged' }; }
    const hadContent = !isSelectEmpty(el);
    if (mode === 'auto') {
      if (hadContent) return { status: 'skipped', reason: 'has-content' };
      if (deepActive(el.ownerDocument) === el) return { status: 'skipped', reason: 'focused' };
      if (touched.has(el)) return { status: 'skipped', reason: 'user-cleared' };
    }
    nativeSetValue(el, option.value);
    if (el.options[el.selectedIndex] !== option) option.selected = true;
    fireInputAndChange(el, option.value);
    touched.set(el, true);
    if (el.options[el.selectedIndex] !== option) return { status: 'failed', reason: 'select-rejected-value' };
    return { status: hadContent ? 'replaced' : 'filled' };
  }

  /* ---------- contenteditable ---------- */

  const ceText = (el) => (typeof el.innerText === 'string' ? el.innerText : el.textContent) || '';

  function setContentEditableManually(el, value) {
    const doc = el.ownerDocument;
    while (el.firstChild) el.removeChild(el.firstChild);
    crlf(value).split('\n').forEach((line, i) => {
      if (i > 0) el.appendChild(doc.createElement('br'));
      if (line) el.appendChild(doc.createTextNode(line));
    });
    fireInputAndChange(el, value);
  }

  function fillContentEditable(el, value, mode) {
    const wanted = squash(value);
    const current = ceText(el);
    if (squash(current) === wanted) { touched.set(el, true); return { status: 'unchanged' }; }
    const hadContent = current.trim() !== '';
    const doc = el.ownerDocument;

    if (mode === 'auto') {
      if (hadContent) return { status: 'skipped', reason: 'has-content' };
      if (deepActive(doc) === el) return { status: 'skipped', reason: 'focused' };
      if (touched.has(el)) return { status: 'skipped', reason: 'user-cleared' };
      setContentEditableManually(el, value);
    } else {
      const prev = deepActive(doc);
      let done = false;
      try {
        el.focus({ preventScroll: true });
        const w = winOf(el);
        const sel = w.getSelection && w.getSelection();
        if (sel && doc.createRange) {
          const range = doc.createRange();
          range.selectNodeContents(el);        // "Ctrl+A" inside the editor
          sel.removeAllRanges();
          sel.addRange(range);
          if (typeof doc.execCommand === 'function') done = doc.execCommand('insertText', false, crlf(value));
        }
      } catch (e) { done = false; }
      if (!done || squash(ceText(el)) !== wanted) setContentEditableManually(el, value);
      try { if (prev && prev !== el && prev.focus) { el.blur(); prev.focus({ preventScroll: true }); } } catch (e) { /* ignore */ }
    }
    touched.set(el, true);
    if (squash(ceText(el)) !== wanted) return { status: 'failed', reason: 'editor-reverted-value' };
    return { status: hadContent ? 'replaced' : 'filled' };
  }

  /**
   * Read-only look at a field for diagnostics: does it already hold exactly this value, does it hold anything,
   * and could the value be applied at all?  Never changes the page.
   */
  function inspect(el, kind, value) {
    try {
      if (kind === 'select') {
        const option = matcher().findOption(el.options, value);
        const cur = el.options[el.selectedIndex];
        return { same: !!option && cur === option, hasContent: !isSelectEmpty(el), applicable: !!option, why: option ? '' : 'no-matching-option' };
      }
      if (kind === 'contenteditable') {
        const cur = ceText(el);
        return { same: squash(cur) === squash(value), hasContent: cur.trim() !== '', applicable: true, why: '' };
      }
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'number' && !/^-?\d+(\.\d+)?$/.test(String(value).trim())) {
        return { same: false, hasContent: el.value.trim() !== '', applicable: false, why: 'value-not-numeric' };
      }
      return { same: el.value === expectedTextValue(el, value), hasContent: el.value.trim() !== '', applicable: true, why: '' };
    } catch (e) {
      return { same: false, hasContent: false, applicable: true, why: '' };
    }
  }

  /**
   * Fill one field. kind comes from fieldDetector.classify().
   * Never throws: failures are reported as { status: 'failed', reason }.
   */
  function fillField(el, kind, value, mode) {
    try {
      if (kind === 'select') return fillSelect(el, value, mode);
      if (kind === 'contenteditable') return fillContentEditable(el, value, mode);
      return fillTextControl(el, value, mode);
    } catch (e) {
      return { status: 'failed', reason: String(e && e.message || e) };
    }
  }

  const api = { fillField, inspect, nativeSetValue, fireInputAndChange };
  root.DFA = root.DFA || {};
  root.DFA.filler = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
