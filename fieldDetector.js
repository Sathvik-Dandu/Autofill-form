/**
 * fieldDetector.js — finds fillable fields and gathers the text "signals" that describe them.
 *
 * Eligible: text-like <input>, <textarea>, single <select>, standard contenteditable roots.
 * Never eligible: password, file, hidden, checkbox, radio, submit, button, reset, image,
 * disabled/readonly controls, and anything invisible (display:none, visibility:hidden, zero size,
 * off-canvas honeypots).
 */
(function (root) {
  'use strict';

  const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'number']);
  const SELECTOR = 'input, textarea, select, [contenteditable]';
  const LABEL_TAGS = new Set(['LABEL', 'SPAN', 'DIV', 'P', 'STRONG', 'B', 'LEGEND', 'TD', 'TH', 'DT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SMALL', 'EM', 'I']);
  const CONTROL_SELECTOR = 'input, select, textarea, button, script, style, [contenteditable]';

  function layoutAvailable(win) {
    try { return !/jsdom/i.test(win.navigator.userAgent); } catch (e) { return true; }
  }

  function parentOf(node) {
    if (node.parentElement) return node.parentElement;
    const r = node.getRootNode && node.getRootNode();
    return r && r.host ? r.host : null; // hop out of an open shadow root
  }

  /** True when the element is actually visible to a person. */
  function isVisible(el) {
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    if (!win) return false;
    try {
      const own = win.getComputedStyle(el);
      if (own.visibility === 'hidden' || own.visibility === 'collapse') return false;
      if (parseFloat(own.opacity) === 0) return false;
      for (let n = el; n; n = parentOf(n)) {
        const cs = win.getComputedStyle(n);
        if (cs.display === 'none') return false;
        // classic honeypot: absolutely positioned far off-screen (works without a layout engine too)
        if ((cs.position === 'absolute' || cs.position === 'fixed') &&
            (parseFloat(cs.left) <= -1000 || parseFloat(cs.top) <= -1000)) return false;
      }
      if (layoutAvailable(win)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 && r.height <= 0) return false;
        if (r.right + win.scrollX <= 0 || r.bottom + win.scrollY <= 0) return false; // off-canvas honeypot
      }
    } catch (e) {
      return false;
    }
    return true;
  }

  function isContentEditableRoot(el) {
    const v = el.getAttribute('contenteditable');
    if (v === null || v === 'false') return false;
    if (v !== '' && v !== 'true' && v !== 'plaintext-only') return false;
    const p = el.parentElement;
    return !(p && p.closest('[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]'));
  }

  // Payment / identity / one-time-code fields are never filled, whatever the rules say.
  const SENSITIVE_RE = /\b(card ?(number|no|holder)|credit ?card|debit ?card|cc ?(num|number|name)|cvv2?|cvc2?|security code|expir(y|ation)|iban|swift|routing number|account number|ssn|social security|passport number|aadhaar|aadhar|otp|one ?time|captcha)\b/i;
  function isSensitive(el) {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (/(^|\s)(cc-|one-time-code|new-password|current-password)/.test(ac)) return true;
    let text = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' ');
    try { Array.from(el.labels || []).forEach((l) => { text += ' ' + (l.textContent || ''); }); } catch (e) { /* ignore */ }
    text = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ');
    return SENSITIVE_RE.test(text);
  }

  /**
   * Classify an element: { eligible, kind, reason }.
   * kind: 'input' | 'textarea' | 'select' | 'contenteditable'
   */
  function classify(el) {
    if (!el || el.nodeType !== 1) return { eligible: false, reason: 'not-element' };
    const tag = el.tagName;
    let kind;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (!TEXT_INPUT_TYPES.has(type)) return { eligible: false, reason: 'type-' + type };
      kind = 'input';
    } else if (tag === 'TEXTAREA') {
      kind = 'textarea';
    } else if (tag === 'SELECT') {
      if (el.multiple) return { eligible: false, reason: 'multiple-select' };
      kind = 'select';
    } else if (isContentEditableRoot(el) || isDesignModeBody(el)) {
      kind = 'contenteditable';
    } else {
      return { eligible: false, reason: 'not-a-field' };
    }
    if (kind !== 'contenteditable' && (el.disabled || el.hasAttribute('disabled'))) return { eligible: false, reason: 'disabled' };
    if (kind !== 'contenteditable' && (el.readOnly || el.hasAttribute('readonly')) && kind !== 'select') return { eligible: false, reason: 'readonly' };
    if (el.closest && el.closest('fieldset[disabled]')) return { eligible: false, reason: 'disabled' };
    if (isSensitive(el)) return { eligible: false, reason: 'sensitive' };
    if (!isVisible(el)) return { eligible: false, reason: 'hidden' };
    return { eligible: true, kind };
  }

  /** Iframe-based rich-text editors (TinyMCE, CKEditor 4, ...) edit the frame's <body>. */
  function isDesignModeBody(el) {
    const d = el.ownerDocument;
    return !!d && el === d.body && String(d.designMode).toLowerCase() === 'on';
  }

  /** Every candidate element with the reason it is (not) eligible. Used by the diagnostics view. */
  function inspectAll(rootNode) {
    const doc = rootNode || document;
    const out = [];
    const seen = new Set();
    function walk(node) {
      node.querySelectorAll(SELECTOR).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        const t = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        if (t === 'hidden') return;                       // not interesting to show
        const c = classify(el);
        out.push({ el, kind: c.kind, eligible: c.eligible, reason: c.reason });
      });
      node.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
    }
    walk(doc);
    if (doc.body && isDesignModeBody(doc.body) && !seen.has(doc.body)) {
      const c = classify(doc.body);
      out.push({ el: doc.body, kind: 'contenteditable', eligible: c.eligible, reason: c.reason });
    }
    return out;
  }

  /** All eligible fields under rootNode, including inside open shadow roots. */
  function collectFields(rootNode) {
    const out = [];
    const seen = new Set();
    function walk(node) {
      node.querySelectorAll(SELECTOR).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        const c = classify(el);
        if (c.eligible) out.push({ el, kind: c.kind });
      });
      node.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
    }
    walk(rootNode || document);
    const doc = rootNode && rootNode.ownerDocument ? rootNode.ownerDocument : (rootNode || document);
    if (doc.body && !seen.has(doc.body) && isDesignModeBody(doc.body)) {
      const c = classify(doc.body);
      if (c.eligible) out.push({ el: doc.body, kind: 'contenteditable' });
    }
    return out;
  }

  /* ---------- signals ---------- */

  function cleanText(node) {
    const clone = node.cloneNode(true);
    clone.querySelectorAll(CONTROL_SELECTOR).forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function shortText(node, max) {
    if (!node || node.nodeType !== 1) return '';
    if (node.matches && node.matches(CONTROL_SELECTOR)) return '';
    if (node.querySelector && node.querySelector('input, select, textarea')) return '';
    const t = cleanText(node);
    return t && t.length <= (max || 80) ? t : '';
  }

  function nearbyText(el) {
    const found = [];
    // 1) closest preceding sibling that looks like a caption
    let prev = el.previousElementSibling;
    if (prev && LABEL_TAGS.has(prev.tagName)) { const t = shortText(prev); if (t) found.push(t); }
    // 2) table / definition-list layouts:  <td>Label</td><td><input></td>
    const cell = el.closest && el.closest('td, dd');
    if (cell) {
      const lab = cell.previousElementSibling;
      if (lab && /^(TD|TH|DT)$/.test(lab.tagName)) { const t = shortText(lab); if (t) found.push(t); }
    }
    // 3) text sitting directly in the parent:  <div>Company <input></div>
    const parent = el.parentElement;
    if (parent) {
      let own = '';
      parent.childNodes.forEach((n) => { if (n.nodeType === 3) own += ' ' + n.textContent; });
      own = own.replace(/\s+/g, ' ').trim();
      if (own && own.length <= 80) found.push(own);
    }
    return found;
  }

  function labelledByText(el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return '';
    const rootNode = el.getRootNode ? el.getRootNode() : el.ownerDocument;
    return ids.map((id) => {
      const n = (rootNode.getElementById ? rootNode.getElementById(id) : null) || el.ownerDocument.getElementById(id);
      return n ? (n.textContent || '').replace(/\s+/g, ' ').trim() : '';
    }).filter(Boolean).join(' ');
  }

  /**
   * Editors that live in an iframe have no label of their own. When the frame is reachable (same origin,
   * which is how TinyMCE/CKEditor work), borrow the clues of the <iframe> and of the textarea it replaces.
   */
  function frameSignals(el) {
    const out = [];
    let fe = null;
    try { fe = el.ownerDocument.defaultView.frameElement; } catch (e) { fe = null; }
    if (!fe) return out;
    const add = (source, text) => { if (text && String(text).trim()) out.push({ source, text: String(text).trim() }); };
    add('aria', fe.getAttribute('aria-label'));
    add('title', fe.getAttribute('title'));
    const baseId = (fe.id || '').replace(/(_ifr|_iframe|-iframe|_frame)$/i, '');
    add('id', baseId);
    add('name', fe.getAttribute('name'));
    const pdoc = fe.ownerDocument;
    const orig = baseId && pdoc.getElementById(baseId);
    if (orig && orig !== fe) {
      try { Array.from(orig.labels || []).forEach((l) => add('label', cleanText(l))); } catch (e) { /* ignore */ }
      add('name', orig.getAttribute && orig.getAttribute('name'));
      add('placeholder', orig.getAttribute && orig.getAttribute('placeholder'));
    }
    return out.concat(nearbyOf(fe));
  }
  function nearbyOf(node) {
    const found = [];
    let cur = node;
    for (let i = 0; i < 3 && cur; i++, cur = cur.parentElement) {
      const prev = cur.previousElementSibling;
      if (prev && LABEL_TAGS.has(prev.tagName)) {
        const t = shortText(prev);
        if (t) { found.push({ source: 'nearby', text: t }); break; }
      }
    }
    return found;
  }

  /** Gather every textual clue about what this field is. Returns [{source,text}]. */
  function getFieldSignals(el) {
    const s = [];
    const add = (source, text) => { if (text && String(text).trim()) s.push({ source, text: String(text).trim() }); };
    const isCE = !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);

    if (!isCE) {
      let labels = [];
      try { labels = Array.from(el.labels || []); } catch (e) { /* ignore */ }
      if (!labels.length && el.id) {
        const rootNode = el.getRootNode ? el.getRootNode() : el.ownerDocument;
        try { labels = Array.from(rootNode.querySelectorAll('label[for="' + String(el.id).replace(/"/g, '\\"') + '"]')); } catch (e) { /* ignore */ }
      }
      labels.forEach((l) => add('label', cleanText(l)));
      add('placeholder', el.getAttribute('placeholder'));
      add('name', el.getAttribute('name'));
      add('autocomplete', el.getAttribute('autocomplete'));
    } else {
      add('placeholder', el.getAttribute('data-placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('placeholder'));
    }
    add('aria', el.getAttribute('aria-label'));
    add('aria', labelledByText(el));
    add('id', el.id);
    add('title', el.getAttribute('title'));
    nearbyText(el).forEach((t) => add('nearby', t));
    if (isCE) nearbyOf(el).forEach((x) => add('nearby', x.text));      // Quill/Summernote wrappers
    if (isCE) frameSignals(el).forEach((x) => add(x.source, x.text));  // TinyMCE/CKEditor iframes
    return s;
  }

  /** A short, human-readable name for the field, taken from what the page shows (used in reports only). */
  function getDisplayLabel(el, signals) {
    const sigs = signals || getFieldSignals(el);
    const clean = (t) => String(t).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[*:]+/g, ' ').replace(/\s+/g, ' ').trim();
    for (const src of ['label', 'aria', 'placeholder', 'title', 'nearby']) {
      const hit = sigs.find((x) => x.source === src && clean(x.text));
      if (hit) { const c = clean(hit.text); return c.length > 60 ? c.slice(0, 57) + '...' : c; }
    }
    for (const src of ['name', 'id']) {
      const hit = sigs.find((x) => x.source === src);
      if (hit) {
        const words = String(hit.text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (words) return words.charAt(0).toUpperCase() + words.slice(1);
      }
    }
    return 'Unlabelled field';
  }

  /* ---------- field fingerprint (to remember an unnamed field) ---------- */

  const idUsable = (id) => !!id && id.length <= 40 && !/\d{3,}/.test(id) && !/[0-9a-f]{8,}/i.test(id);
  const lc = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, ' ').trim();

  /** Attributes that stay the same between visits (dynamic ids with long digit runs / hashes are ignored). */
  function strongKey(el) {
    const a = (n) => lc(el.getAttribute && el.getAttribute(n));
    return [el.tagName.toLowerCase(), a('type'), idUsable(el.id) ? lc(el.id) : '', a('name'), a('placeholder'), a('aria-label'), a('autocomplete'), a('title'), a('role')].join('|');
  }

  /**
   * Stable key for a field: its attributes plus its position among fields with identical attributes.
   * cache: optional Map shared across one scan so each document is indexed once.
   */
  function scopePrefix(el, rootNode) {
    let p = '';
    try {
      const w = el.ownerDocument && el.ownerDocument.defaultView;
      if (w && w.parent && w.parent !== w) p += '@frame:' + (w.location.pathname || '') + ' ';
    } catch (e) { p += '@frame '; }
    if (rootNode && rootNode.host) p += '@shadow:' + String(rootNode.host.tagName || '').toLowerCase() + ' ';
    return p;
  }

  function fingerprintOf(el, cache) {
    const rootNode = (el.getRootNode && el.getRootNode()) || el.ownerDocument;
    let map = cache && cache.get(rootNode);
    if (!map) {
      map = new Map();
      const counts = {};
      Array.from(rootNode.querySelectorAll(SELECTOR)).forEach((n) => {
        const k = strongKey(n);
        counts[k] = (counts[k] || 0);
        map.set(n, k + '#' + counts[k]);
        counts[k]++;
      });
      if (cache) cache.set(rootNode, map);
    }
    return scopePrefix(el, rootNode) + (map.get(el) || (strongKey(el) + '#0'));
  }

  /**
   * Looser key for the same field on sister sites (e.g. every *.mn.co network): only the kind of field,
   * none of the texts, which often contain the site's own name.
   */
  function looseKeyOf(el) {
    const a = (n) => lc(el.getAttribute && el.getAttribute(n));
    const ce = el.isContentEditable || (a('contenteditable') && a('contenteditable') !== 'false') ? 'ce' : '';
    return [el.tagName.toLowerCase(), a('type') || (el.tagName === 'INPUT' ? 'text' : ''), a('role'), ce].join('|');
  }

  const api = { classify, collectFields, inspectAll, getFieldSignals, getDisplayLabel, isVisible, isSensitive, fingerprintOf, looseKeyOf, SELECTOR };
  root.DFA = root.DFA || {};
  root.DFA.detector = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
