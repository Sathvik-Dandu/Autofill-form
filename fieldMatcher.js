/**
 * fieldMatcher.js — decides which saved rule (if any) belongs to a detected field.
 *
 * Matching tiers, strongest first (a stronger tier always beats a weaker one):
 *   1. exact       the field text equals one of the rule's names character for character (ignoring case/spaces)
 *   2. normalized  equal after removing punctuation, case, camelCase, filler words ("Please enter your ...")
 *   3. partial     the rule name plus ONE harmless extra word ("Company" -> "Company Name", "Post Title")
 *   4. synonym     same meaning: known equivalent words ("Company"="Business"="Organization",
 *                  "Phone"="Mobile", "Website"="URL", ...) and the same set of meaningful words in any
 *                  order ("Name of Company" = "Company Name", "Business Address" = "Company Address")
 *   5. fuzzy       very close spelling of every meaningful word ("Organisation" ~ "Organization",
 *                  "Adress" ~ "Address"); strict threshold, whole-word pairing, never for short words
 *   -  wildcard    opt-in patterns written with * ("*title*")
 *
 * Safeguards:
 *   - Extra meaningful words block a match ("Company Address" never gets a "Company Name" value,
 *     "Alternate Email" never gets an "Email" value, "Last Name" never gets "First Name").
 *   - Words containing digits must be identical ("Address 1" vs "Address 2").
 *   - Fuzzy never applies to words shorter than 5 letters and never to contradictory pairs (first/last ...).
 *   - If two DIFFERENT rules (with different values) are equally suitable, nothing is filled: the field is
 *     reported as ambiguous.
 *   - nearby-text and autocomplete clues are trusted only for exact matches.
 *
 * Priority between scopes: a website-specific rule beats a global rule for the same field, except when the
 * global rule matches exactly and the website rule is only a looser match.
 *
 * API: resolve(signals, compiled) -> {kind:'match'|'ambiguous'|'none', match?, candidates?}
 *      findBestRule(signals, compiled) -> match | null   (ambiguous => null: never guess)
 */
(function (root) {
  'use strict';

  /* ---------------- configuration (adjustable internally) ---------------- */
  const CONFIG = {
    fuzzyEnabled: true,
    fuzzyThreshold: 0.84,      // minimum per-word similarity (0..1); higher = stricter
    minFuzzyTokenLength: 5,    // shorter words are only matched exactly / by synonym
    maxFuzzyTokens: 4,         // fuzzy pairing is only attempted for short names
    autoFuzzy: false,          // background auto-fill ignores fuzzy matches; explicit bulk fill applies them
  };
  function configure(patch) { Object.assign(CONFIG, patch || {}); return Object.assign({}, CONFIG); }

  // Words ignored when they appear in a field's label/placeholder ("Please enter your email *").
  const FILLER = new Set(['please', 'enter', 'your', 'you', 'our', 'the', 'a', 'an', 'my',
    'required', 'optional', 'mandatory', 'field', 'here']);
  // The single extra word allowed around a term for a partial match.
  const QUALIFIERS = new Set(['name', 'text', 'box', 'entry', 'value',
    'page', 'meta', 'seo', 'site', 'post', 'listing', 'article', 'blog', 'short', 'long', 'full', 'main']);
  // "Please enter your X", "Please provide your X", "Type your X" -> X
  const LEAD_A = /^(please )?(enter|provide)( your| the| a| an| our| my)? (?=\S)/;
  const LEAD_B = /^(please )?(type|input|write|add|fill in)( in)? (your|the|a|an|our|my) (?=\S)/;

  // Signal sources: weight, and whether only exact matches are trusted.
  const SOURCES = {
    label:        { weight: 1.0,  exactOnly: false },
    aria:         { weight: 1.0,  exactOnly: false },
    placeholder:  { weight: 0.9,  exactOnly: false },
    name:         { weight: 0.9,  exactOnly: false },
    id:           { weight: 0.85, exactOnly: false },
    title:        { weight: 0.8,  exactOnly: false },
    autocomplete: { weight: 0.85, exactOnly: true },
    nearby:       { weight: 0.6,  exactOnly: true },
  };
  const MIN_SCORE = 50;
  const MAX_SIGNAL_TOKENS = 12;
  // Base scores per tier (multiplied by the source weight). exact beats normalized by 2 so duplicates break ties.
  const BASE = { exactRaw: 102, exact: 100, partial: 80, synonym: 72, fuzzy: 40 /* + 20 * similarity */, wildcard: 75 };
  const TIE_EPSILON = 0.01;

  // autocomplete="..." tokens -> words a rule term could use for that field.
  const AUTOCOMPLETE_WORDS = {
    organization: ['organization', 'company'],
    email: ['email'],
    url: ['url', 'website'],
    tel: ['phone', 'telephone'],
    'tel-national': ['phone', 'telephone'],
    'street-address': ['street address', 'address'],
    'address-line1': ['address line 1', 'address'],
    'postal-code': ['zip', 'zip code', 'postal code'],
    'country-name': ['country'],
    country: ['country'],
    name: ['name', 'full name'],
    'given-name': ['first name'],
    'family-name': ['last name'],
    'organization-title': ['job title'],
    'address-level2': ['city'],
    'address-level1': ['state'],
    username: ['username'],
  };

  /* ---------------- synonyms ---------------- */
  // concept -> words that mean the same thing. Keep these SHORT and unambiguous: every entry widens matching.
  const CONCEPT_WORDS = {
    org: ['company', 'organization', 'organisation', 'business', 'firm', 'brand', 'enterprise', 'org', 'corporation', 'corp'],
    phone: ['phone', 'mobile', 'telephone', 'tel', 'cell', 'cellphone'],
    email: ['email', 'mail'],
    web: ['website', 'url', 'web', 'homepage'],
    desc: ['description', 'overview', 'about'],
    zip: ['zip', 'zipcode', 'postal', 'postcode', 'pincode'],
    first: ['first', 'given', 'forename'],
    last: ['last', 'surname', 'family'],
  };
  const CONCEPT_OF = {};
  Object.keys(CONCEPT_WORDS).forEach((c) => CONCEPT_WORDS[c].forEach((w) => { CONCEPT_OF[w] = c; }));
  const CONCEPT_LABEL = { org: 'business', phone: 'phone number', email: 'email address', web: 'website',
    desc: 'description', zip: 'postal code', first: 'first name', last: 'last name' };
  // Multi-word equivalents applied before words are compared.
  const PHRASES = [
    [/\bzip code\b/g, 'zip'], [/\bpostal code\b/g, 'zip'], [/\bpost code\b/g, 'zip'], [/\bpin code\b/g, 'zip'],
    [/\bweb address\b/g, "web"], [/\bweb site\b/g, "web"], [/\bhome page\b/g, 'web'],
    [/\bcontact (number|no)\b/g, 'phone'], [/\bmail id\b/g, 'email'], [/\bemail id\b/g, 'email'],
  ];
  // Words with no meaning of their own when something else is present ("Company Name" = "Company").
  const GENERIC = new Set(['name', 'text', 'box', 'entry', 'value', 'number', 'no', 'num']);
  const STOP = new Set(['of', 'for', 'to', 'the', 'and', 'in', 'on', 'at', 'by', 'with']);
  // Opposites that must never be treated as "similar".
  const CONFLICT_GROUPS = [['first', 'last', 'middle'], ['billing', 'shipping', 'delivery'], ['primary', 'secondary', 'alternate', 'alternative'],
    ['home', 'work', 'office'], ['old', 'new', 'current', 'previous'], ['start', 'end'], ['min', 'max'], ['from', 'to']];

  /* ---------------- text helpers ---------------- */

  /** Normalise text for comparison: de-accent, split camelCase, drop punctuation, lowercase. */
  function normalize(text) {
    if (text == null) return '';
    return String(text)
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/e-mail/g, 'email')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim().replace(/\s+/g, ' ');
  }

  function tokens(text) {
    const n = normalize(text);
    return n ? n.split(' ') : [];
  }

  function stripFiller(toks) {
    const out = toks.filter((t) => !FILLER.has(t));
    return out.length ? out : toks;
  }

  /** Tokens of a field/rule name with filler words and "Please enter your ..." lead-ins removed. */
  function tokensOf(text) {
    let n = normalize(text);
    n = n.replace(LEAD_A, '').replace(LEAD_B, '');
    return stripFiller(n ? n.split(' ') : []);
  }

  function rawKey(text) { return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, ' ').trim(); }

  function stem(w) {
    return w.length > 3 && /[^s]s$/.test(w) && !/(us|is|ss)$/.test(w) ? w.slice(0, -1) : w;
  }

  /**
   * The meaningful words of a name: phrases collapsed, plurals removed, filler/generic words dropped,
   * order-independent and de-duplicated. With mapConcepts, synonyms are replaced by one shared concept id.
   */
  function reduceWords(toks, mapConcepts) {
    let str = toks.join(' ');
    PHRASES.forEach(([re, to]) => { str = str.replace(re, to); });
    let t = str.split(' ').filter(Boolean).map(stem).filter((w) => !STOP.has(w));
    if (mapConcepts) t = t.map((w) => CONCEPT_OF[w] || w);
    t = Array.from(new Set(t));
    const email = t.some((w) => (mapConcepts ? w : CONCEPT_OF[w]) === 'email');
    const web = t.some((w) => (mapConcepts ? w : CONCEPT_OF[w]) === 'web');
    if ((email || web) && t.includes('address')) t = t.filter((w) => w !== 'address');
    if (email && t.includes('id')) t = t.filter((w) => w !== 'id');
    const meaningful = t.filter((w) => !GENERIC.has(w));
    return (meaningful.length ? meaningful : t).sort();
  }
  const conceptSet = (toks) => reduceWords(toks, true);
  const wordSet = (toks) => reduceWords(toks, false);

  function sameSet(a, b) { return a.length === b.length && a.every((x, i) => x === b[i]); }

  function friendlyConcepts(cset) {
    const words = cset.map((c) => CONCEPT_LABEL[c] || c);
    const addr = words.indexOf('address');
    if (addr >= 0) { words.splice(addr, 1); words.push('address'); }
    return words.join(' ');
  }

  /* ---------------- fuzzy similarity ---------------- */

  /** Optimal-string-alignment distance (Levenshtein + adjacent transpositions). */
  function editDistance(a, b) {
    const al = a.length, bl = b.length;
    if (!al) return bl;
    if (!bl) return al;
    const d = [];
    for (let i = 0; i <= al; i++) { d[i] = [i]; }
    for (let j = 0; j <= bl; j++) d[0][j] = j;
    for (let i = 1; i <= al; i++) {
      for (let j = 1; j <= bl; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    return d[al][bl];
  }
  function similarity(a, b) {
    const m = Math.max(a.length, b.length);
    return m ? 1 - editDistance(a, b) / m : 1;
  }
  function conflicting(a, b) {
    return CONFLICT_GROUPS.some((g) => g.includes(a) && g.includes(b) && a !== b);
  }
  /** Similarity of two single words (0 when they must not be treated as alike). */
  function wordSimilarity(a, b) {
    if (a === b) return 1;
    if (CONCEPT_OF[a] && CONCEPT_OF[a] === CONCEPT_OF[b]) return 1;      // known synonyms
    if (/\d/.test(a) || /\d/.test(b)) return 0;
    if (a.length < CONFIG.minFuzzyTokenLength || b.length < CONFIG.minFuzzyTokenLength) return 0;
    if (conflicting(a, b)) return 0;
    const s = similarity(a, b);
    return s >= CONFIG.fuzzyThreshold ? s : 0;
  }
  /** Best one-to-one pairing of equally long word lists; null unless EVERY word has a close partner. */
  function fuzzyPairing(A, B) {
    if (!A.length || A.length !== B.length || A.length > CONFIG.maxFuzzyTokens) return null;
    let best = null;
    const used = new Array(B.length).fill(false);
    (function rec(i, pairs, minSim) {
      if (best && minSim <= best.similarity) return;
      if (i === A.length) { best = { similarity: minSim, pairs: pairs.slice() }; return; }
      for (let j = 0; j < B.length; j++) {
        if (used[j]) continue;
        const s = wordSimilarity(A[i], B[j]);
        if (!s) continue;
        used[j] = true; pairs.push([A[i], B[j]]);
        rec(i + 1, pairs, Math.min(minSim, s));
        pairs.pop(); used[j] = false;
      }
    })(0, [], 1);
    return best && best.pairs.some(([x, y]) => x !== y && !(CONCEPT_OF[x] && CONCEPT_OF[x] === CONCEPT_OF[y])) ? best : null;
  }

  /* ---------------- preparing signals and rules ---------------- */

  /** Turn raw detector signals [{source,text}] into prepared signals ready for matching. */
  function prepareSignals(rawSignals) {
    const out = [];
    for (const s of rawSignals || []) {
      if (!s || !s.text || !SOURCES[s.source]) continue;
      const clean = String(s.text).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
      if (s.source === 'autocomplete') {
        for (const part of String(s.text).toLowerCase().split(/\s+/)) {
          (AUTOCOMPLETE_WORDS[part] || []).forEach((w) => out.push({ source: 'autocomplete', tokens: tokens(w), text: w, raw: rawKey(w) }));
        }
        continue;
      }
      const toks = tokensOf(clean);
      if (!toks.length || toks.length > MAX_SIGNAL_TOKENS) continue; // paragraphs of help text are not field names
      out.push({ source: s.source, tokens: toks, text: String(s.text).replace(/\s+/g, ' ').trim(), raw: rawKey(s.text), cset: conceptSet(toks), words: wordSet(toks) });
    }
    return out;
  }

  /** Opt-in wildcard: "*title*" matches any label containing "title"; "meta*" any label starting with "meta". */
  function wildcardToRegex(term) {
    const parts = String(term).split('*').map((p) => tokens(p).join(' '));
    if (parts.every((p) => !p)) return null;
    const src = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    try { return { re: new RegExp('^' + src + '$'), text: term }; } catch (e) { return null; }
  }

  /** Pre-tokenise rule names once per scan. Legacy rules (nameText only, no terms[]) are supported. */
  function compileRules(rules) {
    return (rules || []).map((rule) => {
      const rawTerms = rule.terms && rule.terms.length ? rule.terms : String(rule.nameText || '').split(/[,\n;]+/);
      const seen = new Set();
      const terms = [];
      rawTerms.forEach((t) => {
        t = String(t).trim();
        if (!t || t.indexOf('*') >= 0) return;
        const toks = tokensOf(t);
        const key = toks.join(' ');
        if (!toks.length || seen.has(key)) return;      // duplicate alias
        seen.add(key);
        terms.push({ raw: t, tokens: toks, cset: conceptSet(toks), words: wordSet(toks) });
      });
      const wild = rawTerms.filter((t) => String(t).indexOf('*') >= 0).map(wildcardToRegex).filter(Boolean);
      return { rule, terms, termTokens: terms.map((x) => x.tokens), wild };
    }).filter((c) => (c.terms.length || c.wild.length) && c.rule.value != null && String(c.rule.value) !== '');
  }

  function indexOfSub(hay, needle) {
    outer: for (let i = 0; i + needle.length <= hay.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  /** Score a single term against a single signal (exact / partial tiers). Returns null when no match. */
  function scoreTermAgainstSignal(termTokens, signal) {
    const cfg = SOURCES[signal.source];
    const sig = signal.tokens;
    if (!cfg || !termTokens.length || !sig.length) return null;
    if (sig.length === termTokens.length && sig.every((t, i) => t === termTokens[i])) {
      return { score: 100 * cfg.weight, tier: 'exact' };
    }
    if (cfg.exactOnly) return null;
    const idx = indexOfSub(sig, termTokens);
    if (idx < 0) return null;
    const extras = sig.filter((_, i) => i < idx || i >= idx + termTokens.length);
    if (extras.length !== 1 || !QUALIFIERS.has(extras[0])) return null;
    return { score: 80 * cfg.weight, tier: 'partial' };
  }

  /** Full tiered scoring of one rule term against one prepared signal. */
  function scoreTerm(term, sig) {
    const cfg = SOURCES[sig.source];
    if (!cfg) return null;
    const w = cfg.weight;
    const base = scoreTermAgainstSignal(term.tokens, sig);
    if (base && base.tier === 'exact') {
      const isRaw = sig.raw === rawKey(term.raw);
      return { score: (isRaw ? BASE.exactRaw : BASE.exact) * w, tier: 'exact', method: isRaw ? 'exact' : 'normalized' };
    }
    if (!cfg.exactOnly && sig.tokens.length === 1 && term.tokens.length > 1 && sig.tokens[0] === term.tokens.join('')) {
      return { score: BASE.exact * w, tier: 'exact', method: 'normalized' };   // "companyname" == "Company Name"
    }
    if (base) return { score: BASE.partial * w, tier: 'partial', method: 'partial' };
    if (cfg.exactOnly) return null;
    if (term.cset.length && sameSet(term.cset, sig.cset)) {
      return { score: BASE.synonym * w, tier: 'synonym', method: 'synonym', concepts: term.cset };
    }
    if (CONFIG.fuzzyEnabled) {
      const fp = fuzzyPairing(term.words, sig.words);
      if (fp) return { score: (BASE.fuzzy + 20 * fp.similarity) * w, tier: 'fuzzy', method: 'fuzzy', similarity: fp.similarity, pairs: fp.pairs };
    }
    return null;
  }

  /** Best score of one compiled rule against all prepared signals of a field. */
  function scoreRule(compiled, signals) {
    let best = null;
    const consider = (cand) => { if (cand.score >= MIN_SCORE && (!best || cand.score > best.score)) best = cand; };
    for (const w of compiled.wild || []) {
      for (const sig of signals) {
        if (sig.source === 'autocomplete' || sig.source === 'nearby') continue;
        if (w.re.test(sig.tokens.join(' '))) {
          consider({ score: BASE.wildcard * SOURCES[sig.source].weight, tier: 'partial', method: 'wildcard', source: sig.source, term: w.text, fieldText: sig.text });
        }
      }
    }
    for (const term of compiled.terms) {
      for (const sig of signals) {
        const r = scoreTerm(term, sig);
        if (r) consider(Object.assign(r, { source: sig.source, term: term.raw, fieldText: sig.text }));
      }
    }
    return best;
  }

  const METHOD_LABEL = {
    exact: 'Exact field name',
    normalized: 'Same name (ignoring capitals and punctuation)',
    partial: 'Same name with one extra word',
    wildcard: 'Wildcard pattern',
    synonym: 'Similar field name (same meaning)',
    fuzzy: 'Similar field name (close spelling)',
  };

  function describeMatch(m) {
    const term = '"' + m.term + '"', field = '"' + m.fieldText + '"';
    switch (m.method) {
      case 'exact': return 'The website field name is exactly the same as your rule name.';
      case 'normalized': return 'The names are the same apart from capital letters, spacing or punctuation.';
      case 'partial': return 'The website field name is your rule name (' + term + ') plus one extra word (' + field + ').';
      case 'wildcard': return 'The field name ' + field + ' fits your wildcard pattern ' + term + '.';
      case 'synonym': return 'Both field names refer to the same thing (' + friendlyConcepts(m.concepts || []) + '): ' + field + ' and ' + term + '.';
      case 'fuzzy': return 'The names are very similar: ' + field + ' and ' + term + '.';
      default: return '';
    }
  }

  function better(a, b) {
    if (!a) return b;
    if (!b) return a;
    return b.score > a.score ? b : a;
  }

  /**
   * Resolve which rule belongs to a field.
   * @returns {{kind:'none'}|{kind:'match', match}|{kind:'ambiguous', candidates:Array}}
   * match = {rule, score, tier, method, methodLabel, explanation, source, term, fieldText, ...}
   */
  function resolve(rawSignals, compiled) {
    const signals = prepareSignals(rawSignals);
    if (!signals.length) return { kind: 'none' };
    const site = [];
    const glob = [];
    for (const c of compiled) {
      const m = scoreRule(c, signals);
      if (!m) continue;
      m.rule = c.rule;
      m.methodLabel = METHOD_LABEL[m.method];
      m.explanation = describeMatch(m);
      (c.rule.scope === 'site' ? site : glob).push(m);
    }
    const byScore = (a, b) => b.score - a.score || (b.rule.updatedAt || 0) - (a.rule.updatedAt || 0);
    site.sort(byScore); glob.sort(byScore);
    let pool;
    if (site.length && glob.length) {
      // Website-specific wins, unless it is only a looser match than an exact global one.
      pool = (glob[0].tier === 'exact' && site[0].tier !== 'exact') ? glob : site;
    } else {
      pool = site.length ? site : glob;
    }
    if (!pool.length) return { kind: 'none' };
    const top = pool[0];
    const rivals = pool.filter((c) => c !== top && c.rule.id !== top.rule.id &&
      Math.abs(c.score - top.score) <= TIE_EPSILON && c.rule.value !== top.rule.value);
    if (rivals.length) {
      return { kind: 'ambiguous', candidates: [top].concat(rivals).map((c) => ({ rule: c.rule, term: c.term, method: c.method, fieldText: c.fieldText })) };
    }
    return { kind: 'match', match: top };
  }

  /** Compatibility wrapper: the matching rule or null. Ambiguous fields return null (never guess). */
  function findBestRule(rawSignals, compiled) {
    const r = resolve(rawSignals, compiled);
    return r.kind === 'match' ? r.match : null;
  }

  /** Match a value to a <select> option: exact value, then exact visible text (normalised). Never guesses. */
  function findOption(options, wanted) {
    const w = normalize(wanted);
    if (!w) return null;
    const usable = Array.from(options).filter((o) => !o.disabled);
    return usable.find((o) => normalize(o.value) === w)
      || usable.find((o) => normalize(o.textContent) === w)
      || null;
  }

  const api = {
    normalize, tokens, tokensOf, conceptSet, prepareSignals, compileRules, scoreTermAgainstSignal, scoreTerm,
    resolve, findBestRule, findOption, similarity, wordSimilarity, configure, CONFIG, METHOD_LABEL, MIN_SCORE,
  };
  root.DFA = root.DFA || {};
  root.DFA.matcher = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
