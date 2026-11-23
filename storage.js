/**
 * storage.js — rule + settings persistence (chrome.storage.local).
 *
 * Loaded by: popup (script tag), background (importScripts), content script.
 * Exposes: globalThis.DFA.storage  (and module.exports for Node tests).
 *
 * Rule shape:
 *   { id, nameText, terms[], value, scope: 'global'|'site', domain, createdAt, updatedAt }
 */
(function (root) {
  'use strict';

  const KEYS = { RULES: 'dfa_rules', SETTINGS: 'dfa_settings', DRAFT: 'dfa_draft', FIELDMAP: 'dfa_fieldmap' };
  const DEFAULT_SETTINGS = { autoFill: true, viewMode: 'popup', rememberField: true };
  const VIEW_MODES = ['popup', 'panel', 'window'];

  /* ---------- pure helpers (no chrome.* needed) ---------- */

  /** Lowercase / de-accent / strip punctuation. Mirrors fieldMatcher.normalize for key building. */
  function normText(text) {
    return String(text == null ? '' : text)
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/e-mail/g, 'email')
      .replace(/[^\p{L}\p{N}*]+/gu, ' ')
      .trim().replace(/\s+/g, ' ');
  }

  /** "Company Name, Business Name,, Organization" -> ['Company Name','Business Name','Organization'] */
  function parseTerms(text) {
    const seen = new Set();
    const out = [];
    String(text == null ? '' : text).split(/[,\n;]+/).forEach((raw) => {
      const t = raw.trim();
      const key = normText(t);
      if (!t || !key || seen.has(key)) return;
      seen.add(key);
      out.push(t);
    });
    return out;
  }

  /** "https://www.Example.com/path?x" -> "example.com"; returns '' when invalid. */
  function normalizeDomain(input) {
    let s = String(input == null ? '' : input).trim().toLowerCase();
    if (!s) return '';
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');   // scheme
    s = s.replace(/[/?#].*$/, '');                    // path/query/hash
    s = s.replace(/^[^@]*@/, '');                     // userinfo
    s = s.replace(/:\d+$/, '');                       // port
    s = s.replace(/^www\./, '').replace(/\.$/, '');
    if (!/^[a-z0-9.-]+$/.test(s)) return '';
    if (s !== 'localhost' && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return '';
    return s;
  }

  function hostMatchesDomain(host, domain) {
    const h = normalizeDomain(host);
    const d = normalizeDomain(domain);
    if (!h || !d) return false;
    return h === d || h.endsWith('.' + d);
  }

  /** Rules that apply to a given website host (global rules + matching site rules). */
  function rulesForHosts(rules, hosts) {
    const list = (Array.isArray(hosts) ? hosts : [hosts]).filter(Boolean);
    return (rules || []).filter((r) => {
      if (!r || !r.value) return false;
      if (r.scope !== 'site') return true;
      return list.some((h) => hostMatchesDomain(h, r.domain));
    });
  }

  /** Identity of a rule: same scope + domain + same set of matching terms => same rule. */
  function ruleKey(rule) {
    const terms = (rule.terms && rule.terms.length ? rule.terms : parseTerms(rule.nameText))
      .map(normText).filter(Boolean).sort();
    return [rule.scope === 'site' ? 'site:' + normalizeDomain(rule.domain) : 'global', terms.join('|')].join('::');
  }

  function newId() {
    return 'r_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  /** Validate + clean user input from the popup form. */
  function validateRuleInput(input) {
    const terms = parseTerms(input && input.nameText);
    if (!terms.length) return { ok: false, error: 'Enter at least one field name (separate alternatives with commas).' };
    const value = input && input.value != null ? String(input.value) : '';
    if (!value.trim()) return { ok: false, error: 'Enter the value to paste. Empty values are not allowed (they would wipe fields).' };
    const scope = input && input.scope === 'site' ? 'site' : 'global';
    let domain = '';
    if (scope === 'site') {
      domain = normalizeDomain(input.domain);
      if (!domain) return { ok: false, error: 'Enter a valid website/domain for a website-specific rule (e.g. example.com).' };
    }
    return { ok: true, cleaned: { nameText: terms.join(', '), terms, value, scope, domain } };
  }

  /* ---------- chrome.storage access ---------- */

  function area() {
    const c = root.chrome;
    if (!c || !c.storage || !c.storage.local) throw new Error('chrome.storage.local is not available');
    return c.storage.local;
  }
  async function readKey(key, fallback) {
    const res = await area().get(key);
    return res && res[key] !== undefined ? res[key] : fallback;
  }
  async function writeKey(key, val) {
    await area().set({ [key]: val });
  }

  // Serialise all read-modify-write operations so rapid clicks can never interleave and duplicate rules.
  let chain = Promise.resolve();
  function enqueue(fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }

  async function getRules() {
    const rules = await readKey(KEYS.RULES, []);
    return Array.isArray(rules) ? rules : [];
  }
  async function getSettings() {
    const s = await readKey(KEYS.SETTINGS, {});
    return Object.assign({}, DEFAULT_SETTINGS, s || {});
  }
  function setSettings(patch) {
    return enqueue(async () => {
      const next = Object.assign({}, await getSettings(), patch);
      await writeKey(KEYS.SETTINGS, next);
      return next;
    });
  }

  /**
   * Create or update a rule.
   *  - With input.id: updates that rule in place (never creates a duplicate). If the edit makes it
   *    identical to another rule, the other one is removed (merged).
   *  - Without id: if an identical rule (same scope/domain/terms) exists, it is updated instead.
   * Returns { rule, created, merged }.
   */
  function upsertRule(input) {
    return enqueue(async () => {
      const v = validateRuleInput(input);
      if (!v.ok) throw new Error(v.error);
      const c = v.cleaned;
      const rules = await getRules();
      const now = Date.now();
      const key = ruleKey(c);
      let created = false;
      let merged = 0;
      let target = input.id ? rules.find((r) => r.id === input.id) : null;

      if (target) {
        // keep any other rule that now collides with the edited one from becoming a duplicate
        for (let i = rules.length - 1; i >= 0; i--) {
          if (rules[i].id !== target.id && ruleKey(rules[i]) === key) { rules.splice(i, 1); merged++; }
        }
      } else {
        target = rules.find((r) => ruleKey(r) === key) || null;
        if (!target) {
          target = { id: newId(), createdAt: now };
          rules.push(target);
          created = true;
        }
      }
      Object.assign(target, {
        nameText: c.nameText, terms: c.terms, value: c.value,
        scope: c.scope, domain: c.domain, updatedAt: now,
      });
      await writeKey(KEYS.RULES, rules);
      return { rule: Object.assign({}, target), created, merged };
    });
  }

  function deleteRule(id) {
    return enqueue(async () => {
      const rules = await getRules();
      const next = rules.filter((r) => r.id !== id);
      await writeKey(KEYS.RULES, next);
      // forget fields that were assigned to this rule
      const map = await readKey(KEYS.FIELDMAP, {});
      let changed = false;
      Object.keys(map || {}).forEach((h) => {
        const kept = map[h].filter((x) => x.ruleId !== id);
        if (kept.length !== map[h].length) { changed = true; if (kept.length) map[h] = kept; else delete map[h]; }
      });
      if (changed) await writeKey(KEYS.FIELDMAP, map);
      return rules.length - next.length;
    });
  }

  /**
   * Rules keep the order you gave them. New rules go to the end; editing a rule never moves it.
   * moveRule shifts one rule to a new position (0-based, clamped).
   */
  function moveRule(id, toIndex) {
    return enqueue(async () => {
      const rules = await getRules();
      const from = rules.findIndex((r) => r.id === id);
      if (from < 0) return rules;
      const to = Math.max(0, Math.min(rules.length - 1, Number(toIndex) || 0));
      if (to === from) return rules;
      const [r] = rules.splice(from, 1);
      rules.splice(to, 0, r);
      await writeKey(KEYS.RULES, rules);
      return rules;
    });
  }

  function clearRules() {
    return enqueue(async () => {
      const n = (await getRules()).length;
      await writeKey(KEYS.RULES, []);
      await writeKey(KEYS.FIELDMAP, {});
      return n;
    });
  }

  /* ---- remembered fields: "this unnamed field on this website uses this rule" ---- */
  const MAX_MAPPINGS_PER_HOST = 200;

  async function getFieldMap() {
    const m = await readKey(KEYS.FIELDMAP, {});
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }
  /** Flat list of remembered fields for the given hostnames (pure; map comes from getFieldMap). */
  function mapForHosts(map, hosts) {
    const out = [];
    const seen = new Set();
    (hosts || []).forEach((h) => {
      const k = normalizeDomain(h);
      if (!k || seen.has(k)) return;
      seen.add(k);
      ((map || {})[k] || []).forEach((x) => out.push(x));
    });
    return out;
  }
  function addFieldMapping(host, key, ruleId, label) {
    return enqueue(async () => {
      const h = normalizeDomain(host);
      if (!h || !key || !ruleId) throw new Error('Cannot remember this field.');
      const map = await getFieldMap();
      const list = (map[h] || []).filter((x) => x.key !== key);
      list.push({ key, ruleId, label: String(label || '').slice(0, 60), at: Date.now() });
      map[h] = list.slice(-MAX_MAPPINGS_PER_HOST);
      await writeKey(KEYS.FIELDMAP, map);
      return map[h].length;
    });
  }
  function clearFieldMap() {
    return enqueue(async () => {
      const n = Object.values(await getFieldMap()).reduce((a, l) => a + l.length, 0);
      await writeKey(KEYS.FIELDMAP, {});
      return n;
    });
  }

  async function getDraft() { return readKey(KEYS.DRAFT, null); }
  function setDraft(d) { return enqueue(() => writeKey(KEYS.DRAFT, d)); }

  const api = {
    KEYS, DEFAULT_SETTINGS, VIEW_MODES,
    normText, parseTerms, normalizeDomain, hostMatchesDomain, rulesForHosts, ruleKey, validateRuleInput,
    getRules, getSettings, setSettings, upsertRule, deleteRule, moveRule, clearRules, getDraft, setDraft,
    getFieldMap, mapForHosts, addFieldMapping, clearFieldMap,
  };

  root.DFA = root.DFA || {};
  root.DFA.storage = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
