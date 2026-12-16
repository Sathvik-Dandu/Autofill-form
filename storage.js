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

  const KEYS = { RULES: 'dfa_rules', SETTINGS: 'dfa_settings', DRAFT: 'dfa_draft', FIELDMAP: 'dfa_fieldmap', WORKSPACES: 'dfa_workspaces', ACTIVE_WS: 'dfa_active_workspace', OVERLAY: 'dfa_overlay', BUTTONS: 'dfa_buttons' };
  const DEFAULT_SETTINGS = { autoFill: true, viewMode: 'popup', rememberField: true, rememberAcross: false, autoClick: true, clickDelaySec: 3, buttonNames: '', buttonScope: 'any', rememberButton: true };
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
    if (!c || !c.storage || !c.storage.local) throw new Error('The extension was reloaded. Close this and open the assistant again.');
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

  // Second-level labels that are really part of a country suffix (example.co.uk, site.com.au).
  const SLD = /^(co|com|org|net|ac|gov|edu|ne|or|go)$/;

  /**
   * The "family" a site belongs to: fernazer-xyz.mn.co -> mn.co, a.b.example.com -> example.com.
   * Null when the host is already the bare domain (nothing to share with).
   */
  function familyOf(host) {
    const h = normalizeDomain(host);
    if (!h || h === 'localhost' || /^\d+(\.\d+){3}$/.test(h)) return null;
    const parts = h.split('.');
    const take = parts.length >= 3 && parts[parts.length - 1].length === 2 && SLD.test(parts[parts.length - 2]) ? 3 : 2;
    if (parts.length <= take) return null;
    return parts.slice(-take).join('.');
  }
  /** Storage key of a remembered-field list: "example.com" for one site, "*.example.com" for every site under it. */
  function mapKey(k) {
    const s = String(k == null ? '' : k).trim().toLowerCase();
    if (s.startsWith('*.')) { const d = normalizeDomain(s.slice(2)); return d && d.includes('.') ? '*.' + d : ''; }
    return normalizeDomain(s);
  }

  async function getFieldMap() {
    const m = await readKey(KEYS.FIELDMAP, {});
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }
  /**
   * Flat list of remembered fields for the given hostnames (pure; map comes from getFieldMap).
   * Includes fields remembered for a whole family ("*.mn.co" applies on fernazer-xyz.mn.co).
   * Each entry carries scope: the storage key it came from.
   */
  function mapForHosts(map, hosts) {
    const out = [];
    const seen = new Set();
    const add = (k) => {
      if (!k || seen.has(k)) return;
      seen.add(k);
      ((map || {})[k] || []).forEach((x) => out.push(Object.assign({}, x, { scope: k })));
    };
    (hosts || []).forEach((h) => add(normalizeDomain(h)));
    (hosts || []).forEach((h) => {
      const parts = normalizeDomain(h).split('.');
      for (let i = 1; i <= parts.length - 2; i++) add('*.' + parts.slice(i).join('.'));
    });
    return out;
  }
  /**
   * Remember that a field uses a rule. opts.family: remember it for every site in the host's family
   * (e.g. all *.mn.co sites), with opts.loose as a looser key for sites whose markup differs slightly.
   */
  function addFieldMapping(host, key, ruleId, label, opts) {
    opts = opts || {};
    return enqueue(async () => {
      const site = normalizeDomain(host);
      const fam = opts.family ? familyOf(host) : null;
      const h = fam ? '*.' + fam : site;
      if (!h || !key || !ruleId) throw new Error('Cannot remember this field.');
      const map = await getFieldMap();
      if (fam && map[site]) {   // the family entry replaces a copy kept for this one site
        map[site] = map[site].filter((x) => x.key !== key);
        if (!map[site].length) delete map[site];
      }
      const list = (map[h] || []).filter((x) => x.key !== key);
      const entry = { key, ruleId, label: String(label || '').slice(0, 60), at: Date.now() };
      if (fam && opts.loose) entry.loose = String(opts.loose).slice(0, 200);
      list.push(entry);
      map[h] = list.slice(-MAX_MAPPINGS_PER_HOST);
      await writeKey(KEYS.FIELDMAP, map);
      return map[h].length;
    });
  }
  function removeFieldMapping(host, key) {
    return enqueue(async () => {
      const h = mapKey(host);
      const map = await getFieldMap();
      const list = (map[h] || []).filter((x) => x.key !== key);
      if (list.length) map[h] = list; else delete map[h];
      await writeKey(KEYS.FIELDMAP, map);
      return list.length;
    });
  }

  function clearFieldMap() {
    return enqueue(async () => {
      const n = Object.values(await getFieldMap()).reduce((a, l) => a + l.length, 0);
      await writeKey(KEYS.FIELDMAP, {});
      return n;
    });
  }

  /* ---- remembered buttons: "after filling, click this button" (one per site or per family of sites) ---- */

  function cleanButtonSig(sig) {
    const t = (v, n) => String(v == null ? '' : v).slice(0, n);
    sig = sig || {};
    return { tag: t(sig.tag, 20), type: t(sig.type, 20), text: t(sig.text, 80), aria: t(sig.aria, 80), label: t(sig.label, 60) };
  }
  /**
   * "Post Now, Submit, #publish-btn" -> button signatures, in the order typed (the first one found on a page wins).
   * A plain entry matches the button's text, label, id or name; "#x" matches only the id x. Pasted HTML is reduced to its text.
   */
  function parseButtonNames(text) {
    const out = [];
    const seen = new Set();
    String(text == null ? '' : text).replace(/<[^>]*>/g, ' ').split(/[,\n;]+/).forEach((raw) => {
      const t = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!t || seen.has(t.toLowerCase())) return;
      const sig = t[0] === '#' ? { id: t.slice(1).trim(), idOnly: true, label: t } : { text: normText(t), aria: normText(t), id: t, label: t };
      if (!(sig.idOnly ? sig.id : sig.text)) return;
      seen.add(t.toLowerCase());
      out.push(sig);
    });
    return out.slice(0, 30);
  }
  /** Add a picked button to the "Button names" list, which applies to every site. */
  function addButtonName(sig) {
    return enqueue(async () => {
      const name = sig && (sig.text || sig.aria) ? String(sig.label || sig.text || sig.aria).replace(/[,;<>\n]+/g, ' ').trim() : sig && sig.id ? '#' + sig.id : '';
      const entry = parseButtonNames(name)[0];
      if (!entry) throw new Error('This button has no text, label or id to remember it by.');
      const s = await getSettings();
      const have = parseButtonNames(s.buttonNames);
      if (!have.some((x) => (entry.idOnly ? x.idOnly && x.id === entry.id : x.text === entry.text))) {
        const cur = String(s.buttonNames || '').replace(/[\s,]+$/, '');
        await writeKey(KEYS.SETTINGS, Object.assign({}, s, { buttonNames: cur ? cur + ', ' + name : name }));
      }
      return name;
    });
  }
  async function getButtons() {
    const m = await readKey(KEYS.BUTTONS, {});
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }
  /** The button remembered for a site: its own entry first, then the closest family entry ("*.mn.co"). Pure. */
  function buttonForHosts(map, hosts) {
    for (const h of hosts || []) {
      const k = normalizeDomain(h);
      if (k && map && map[k]) return Object.assign({ scope: k }, map[k]);
    }
    for (const h of hosts || []) {
      const parts = normalizeDomain(h).split('.');
      for (let i = 1; i <= parts.length - 2; i++) {
        const k = '*.' + parts.slice(i).join('.');
        if (map && map[k]) return Object.assign({ scope: k }, map[k]);
      }
    }
    return null;
  }
  function setButton(host, sig, opts) {
    opts = opts || {};
    return enqueue(async () => {
      const site = normalizeDomain(host);
      const fam = opts.family ? familyOf(host) : null;
      const k = fam ? '*.' + fam : site;
      const clean = cleanButtonSig(sig);
      if (!k || !(clean.text || clean.aria)) throw new Error('Cannot remember this button (it has no text or label).');
      const map = await getButtons();
      if (fam) delete map[site];
      map[k] = { sig: clean, at: Date.now() };
      await writeKey(KEYS.BUTTONS, map);
      return k;
    });
  }
  function removeButton(key) {
    return enqueue(async () => {
      const map = await getButtons();
      delete map[mapKey(key)];
      await writeKey(KEYS.BUTTONS, map);
    });
  }

  /* ---- workspaces: named sets of rules you can save, load, export to a file and import in any Chrome profile ---- */
  const WORKSPACE_FORMAT = 'dynamic-form-assistant/workspace';

  function cleanName(name) { return String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 60); }

  /** Remembered fields that point at the given rules, keyed by host. */
  function fieldmapFor(map, ruleIds) {
    const ids = new Set(ruleIds);
    const out = {};
    Object.keys(map || {}).forEach((h) => {
      const kept = (map[h] || []).filter((x) => ids.has(x.ruleId));
      if (kept.length) out[h] = kept;
    });
    return out;
  }

  /** Validate rules coming from a file or an old workspace; drops anything malformed, keeps order. */
  function sanitizeRules(list) {
    const out = [];
    const seenIds = new Set();
    const seenKeys = new Set();
    (Array.isArray(list) ? list : []).forEach((r) => {
      if (!r || typeof r !== 'object') return;
      const v = validateRuleInput({ nameText: r.nameText || (Array.isArray(r.terms) ? r.terms.join(', ') : ''), value: r.value, scope: r.scope, domain: r.domain });
      if (!v.ok) return;
      const key = ruleKey(v.cleaned);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      let id = typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) && !seenIds.has(r.id) ? r.id : newId();
      seenIds.add(id);
      const now = Date.now();
      out.push(Object.assign({ id, createdAt: Number(r.createdAt) || now, updatedAt: Number(r.updatedAt) || now }, v.cleaned));
    });
    return out;
  }

  function sanitizeFieldmap(map, ruleIds) {
    const ids = new Set(ruleIds);
    const out = {};
    if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
    Object.keys(map).forEach((h) => {
      const host = mapKey(h);
      if (!host || !Array.isArray(map[h])) return;
      const kept = map[h].filter((x) => x && typeof x.key === 'string' && ids.has(x.ruleId))
        .map((x) => {
          const e = { key: x.key.slice(0, 600), ruleId: x.ruleId, label: String(x.label || '').slice(0, 60), at: Number(x.at) || Date.now() };
          if (host.startsWith('*.') && typeof x.loose === 'string') e.loose = x.loose.slice(0, 200);
          return e;
        });
      if (kept.length) out[host] = kept.slice(-MAX_MAPPINGS_PER_HOST);
    });
    return out;
  }

  async function getWorkspaces() {
    const list = await readKey(KEYS.WORKSPACES, []);
    return Array.isArray(list) ? list : [];
  }
  async function getActiveWorkspace() { return readKey(KEYS.ACTIVE_WS, null); }

  /** Save the current rules (and their remembered fields) under a name. Same name (any case) overwrites. */
  function saveWorkspace(name) {
    return enqueue(async () => {
      const n = cleanName(name);
      if (!n) throw new Error('Give the workspace a name.');
      const rules = await getRules();
      if (!rules.length) throw new Error('There are no rules to save yet.');
      const list = await getWorkspaces();
      const now = Date.now();
      let ws = list.find((w) => w.name.toLowerCase() === n.toLowerCase());
      const created = !ws;
      if (!ws) { ws = { id: 'w_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 6), createdAt: now }; list.push(ws); }
      Object.assign(ws, { name: n, rules, fieldmap: fieldmapFor(await getFieldMap(), rules.map((r) => r.id)), updatedAt: now });
      await writeKey(KEYS.WORKSPACES, list);
      await writeKey(KEYS.ACTIVE_WS, ws.id);
      return { workspace: ws, created };
    });
  }

  /** Replace the current rules with a saved workspace's rules, in its saved order. */
  function loadWorkspace(id) {
    return enqueue(async () => {
      const ws = (await getWorkspaces()).find((w) => w.id === id);
      if (!ws) throw new Error('That workspace no longer exists.');
      const rules = sanitizeRules(ws.rules);
      await writeKey(KEYS.RULES, rules);
      // keep remembered fields of other rules out; bring back the workspace's own
      await writeKey(KEYS.FIELDMAP, sanitizeFieldmap(ws.fieldmap, rules.map((r) => r.id)));
      await writeKey(KEYS.ACTIVE_WS, ws.id);
      return { workspace: ws, count: rules.length };
    });
  }

  function renameWorkspace(id, name) {
    return enqueue(async () => {
      const n = cleanName(name);
      if (!n) throw new Error('Give the workspace a name.');
      const list = await getWorkspaces();
      if (list.some((w) => w.id !== id && w.name.toLowerCase() === n.toLowerCase())) throw new Error('Another workspace already has that name.');
      const ws = list.find((w) => w.id === id);
      if (!ws) throw new Error('That workspace no longer exists.');
      ws.name = n;
      await writeKey(KEYS.WORKSPACES, list);
      return ws;
    });
  }

  function deleteWorkspace(id) {
    return enqueue(async () => {
      const list = await getWorkspaces();
      const next = list.filter((w) => w.id !== id);
      await writeKey(KEYS.WORKSPACES, next);
      if ((await getActiveWorkspace()) === id) await writeKey(KEYS.ACTIVE_WS, null);
      return list.length - next.length;
    });
  }

  /** The JSON written to disk. Plain data only, readable and hand-editable. */
  function workspaceToFile(ws) {
    return {
      format: WORKSPACE_FORMAT, version: 1, exportedAt: new Date().toISOString(),
      name: ws.name,
      rules: (ws.rules || []).map((r) => ({ id: r.id, nameText: r.nameText, terms: r.terms, value: r.value, scope: r.scope, domain: r.domain })),
      rememberedFields: ws.fieldmap || {},
    };
  }

  /** Parse a workspace file (text). Returns { name, rules, fieldmap } or throws a readable error. */
  function parseWorkspaceFile(text) {
    let data;
    try { data = JSON.parse(String(text).replace(/^﻿/, '')); } catch (e) { throw new Error('That file is not valid JSON.'); }
    if (Array.isArray(data)) data = { rules: data };                       // a bare list of rules is accepted too
    if (!data || typeof data !== 'object' || !Array.isArray(data.rules)) throw new Error('That file is not a Form Assistant workspace.');
    if (data.format && data.format !== WORKSPACE_FORMAT) throw new Error('That file is not a Form Assistant workspace.');
    const rules = sanitizeRules(data.rules);
    if (!rules.length) throw new Error('The file has no usable rules.');
    return { name: cleanName(data.name) || 'Imported workspace', rules, fieldmap: sanitizeFieldmap(data.rememberedFields || data.fieldmap, rules.map((r) => r.id)) };
  }

  /** Store an imported workspace. A name that already exists gets " (2)", " (3)"… so nothing is overwritten. */
  function importWorkspace(parsed) {
    return enqueue(async () => {
      const list = await getWorkspaces();
      let name = parsed.name;
      const taken = (n) => list.some((w) => w.name.toLowerCase() === n.toLowerCase());
      for (let i = 2; taken(name); i++) name = cleanName(parsed.name).slice(0, 54) + ' (' + i + ')';
      const now = Date.now();
      const ws = { id: 'w_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 6), name, rules: parsed.rules, fieldmap: parsed.fieldmap, createdAt: now, updatedAt: now };
      list.push(ws);
      await writeKey(KEYS.WORKSPACES, list);
      return ws;
    });
  }

  async function getDraft() { return readKey(KEYS.DRAFT, null); }
  function setDraft(d) { return enqueue(() => writeKey(KEYS.DRAFT, d)); }

  const api = {
    KEYS, DEFAULT_SETTINGS, VIEW_MODES,
    normText, parseTerms, normalizeDomain, hostMatchesDomain, rulesForHosts, ruleKey, validateRuleInput,
    getRules, getSettings, setSettings, upsertRule, deleteRule, moveRule, clearRules, getDraft, setDraft,
    getFieldMap, mapForHosts, addFieldMapping, familyOf, mapKey,
    parseButtonNames, addButtonName, getButtons, buttonForHosts, setButton, removeButton, removeFieldMapping, clearFieldMap,
    getWorkspaces, getActiveWorkspace, saveWorkspace, loadWorkspace, renameWorkspace, deleteWorkspace,
    workspaceToFile, parseWorkspaceFile, importWorkspace, sanitizeRules,
  };

  root.DFA = root.DFA || {};
  root.DFA.storage = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
