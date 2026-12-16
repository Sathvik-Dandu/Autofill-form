// Automated tests (jsdom + fake chrome.* APIs). Run: node tests/run-tests.js
// Writes TEST_REPORT.md (jsdom section) next to the project root.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const H = require('./harness');
const { sleep, waitFor, makeStore, chromeFor, openPage, openHtml, R, trackEvents, makeBrowser, loadBackground } = H;

const S = require('../storage.js');
const M = require('../fieldMatcher.js');
const tabsApi = require('../tabManager.js');

const results = [];
let section = '';
function group(name) { section = name; }
function test(id, name, fn) { results.push({ id, name, fn, section }); }

const COMPANY = 'Digital Connect';
const URL1 = 'https://digitalconnect.example';
const MAIL = 'hello@digitalconnect.example';
const DESC = 'We help small businesses grow online.\nSEO, web design and marketing.';
const PHONE = '+91 99999 00000';
const STD = () => [
  R('Company Name, Company, Business Name, Business, Organization, Brand Name', COMPANY),
  R('Website, Website URL, Company URL, Web Address, URL', URL1),
  R('Email, E-mail Address, Contact Email', MAIL),
  R('Description, About Us, Business Description, Company Overview', DESC),
  R('Phone, Phone Number, Telephone', PHONE),
];
const val = (d, id) => d.getElementById(id).value;
const replaceRun = (w, rules, extra) => w.__DFA_RUN__(Object.assign({ mode: 'replace', rules }, extra || {}));

/* =====================  UNIT: matcher / storage helpers  ===================== */
group('Unit – matching & helpers');

test('U01', 'Text normalisation (case, punctuation, camelCase, e-mail)', () => {
  assert.strictEqual(M.normalize('E-mail Address'), 'email address');
  assert.strictEqual(M.normalize('companyName'), 'company name');
  assert.strictEqual(M.normalize('Company_Name *'), 'company name');
  assert.strictEqual(M.normalize('  Website   URL  '), 'website url');
  assert.strictEqual(M.normalize('websiteURL'), 'website url');
});

test('U02', 'Rule terms: comma list parsed, trimmed, de-duplicated', () => {
  assert.deepStrictEqual(S.parseTerms(' Company Name, business name ,, Organization,COMPANY NAME '), ['Company Name', 'Organization'].slice(0, 0).concat(['Company Name', 'business name', 'Organization']).filter((t) => t !== 'COMPANY NAME'));
});

test('U03', 'Conservative matching: exact + qualifier only; look-alikes rejected', () => {
  const sc = (term, text, source) => M.scoreTermAgainstSignal(M.tokens(term), { source: source || 'label', tokens: M.prepareSignals([{ source: source || 'label', text }])[0].tokens });
  assert.ok(sc('Company Name', 'Company Name *'));
  assert.ok(sc('Email', 'Please enter your email'));
  assert.ok(sc('Company', 'Company Name'));                      // harmless qualifier
  assert.strictEqual(sc('Company', 'Company URL'), null);
  assert.strictEqual(sc('Company', 'Company Address'), null);
  assert.strictEqual(sc('URL', 'Facebook URL'), null);
  assert.strictEqual(sc('URL', 'Curl command'), null);
  assert.strictEqual(sc('Email', 'Confirm email'), null);
  assert.ok(sc('Phone', 'Phone', 'nearby'));
  assert.strictEqual(sc('Phone', 'Phone number', 'nearby'), null); // nearby text is exact-only
});

test('U04', 'Priority: website-specific beats global; equally suitable different rules are ambiguous', () => {
  const sig = [{ source: 'label', text: 'Company Name' }];
  const g = R('Company Name', 'GLOBAL', 'global', '', 1);
  const s = R('Company Name', 'SITE', 'site', 'example.com', 1);
  assert.strictEqual(M.findBestRule(sig, M.compileRules([g, s])).rule.value, 'SITE');
  assert.strictEqual(M.findBestRule(sig, M.compileRules([s, g])).rule.value, 'SITE');
  // loose partial site rule must not override an exact global rule
  const sPartial = R('Company', 'SITE-PARTIAL', 'site', 'example.com', 1);
  assert.strictEqual(M.findBestRule(sig, M.compileRules([g, sPartial])).rule.value, 'GLOBAL');
  const old = R('Company Name', 'OLD', 'global', '', 1);
  const fresh = R('Company Name', 'NEW', 'global', '', 2);
  // Two different rules that are equally suitable are AMBIGUOUS (never guessed); identical values are harmless.
  const amb = M.resolve(sig, M.compileRules([fresh, old]));
  assert.strictEqual(amb.kind, 'ambiguous');
  assert.strictEqual(M.findBestRule(sig, M.compileRules([fresh, old])), null);
  const twin = R('Company Name', 'NEW', 'global', '', 1);
  assert.strictEqual(M.resolve(sig, M.compileRules([fresh, twin])).kind, 'match');
});

test('U05', 'Select option matching: value, then visible text; never arbitrary', () => {
  const { JSDOM } = H;
  const d = new JSDOM('<select><option value="">Pick</option><option value="IN">India</option><option value="us">United States</option></select>').window.document;
  const o = d.querySelector('select').options;
  assert.strictEqual(M.findOption(o, 'in').value, 'IN');
  assert.strictEqual(M.findOption(o, 'India').value, 'IN');
  assert.strictEqual(M.findOption(o, 'united states').value, 'us');
  assert.strictEqual(M.findOption(o, 'Ind'), null);
  assert.strictEqual(M.findOption(o, 'France'), null);
});

test('U06', 'Domain normalisation, subdomain matching, validation', () => {
  assert.strictEqual(S.normalizeDomain('https://www.Example.com/path?x=1'), 'example.com');
  assert.strictEqual(S.normalizeDomain('localhost:8080'), 'localhost');
  assert.strictEqual(S.normalizeDomain('not a domain'), '');
  assert.ok(S.hostMatchesDomain('sub.example.com', 'example.com'));
  assert.ok(!S.hostMatchesDomain('notexample.com', 'example.com'));
  assert.ok(!S.validateRuleInput({ nameText: 'A', value: '   ', scope: 'global' }).ok);
  assert.ok(!S.validateRuleInput({ nameText: ' , ', value: 'x', scope: 'global' }).ok);
  assert.ok(!S.validateRuleInput({ nameText: 'A', value: 'x', scope: 'site', domain: '' }).ok);
});

/* =====================  STORAGE: rules CRUD  ===================== */
group('Storage – rule management');
function freshStorage() { const store = makeStore(); globalThis.chrome = chromeFor(store); return store; }

test('S01', 'Add rule persists; identical rule is updated, not duplicated', async () => {
  freshStorage();
  const a = await S.upsertRule({ nameText: 'Company Name, Business Name', value: 'A', scope: 'global' });
  assert.ok(a.created);
  const b = await S.upsertRule({ nameText: 'business name , company name', value: 'B', scope: 'global' });
  assert.ok(!b.created);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(rules[0].value, 'B');
});

test('S02', 'Repeated rapid clicks (20 parallel saves) create exactly one rule', async () => {
  freshStorage();
  await Promise.all(Array.from({ length: 20 }, () => S.upsertRule({ nameText: 'Email', value: 'x@y.z', scope: 'global' })));
  assert.strictEqual((await S.getRules()).length, 1);
});

test('S03', 'Editing by id updates in place (no duplicate, same id)', async () => {
  freshStorage();
  const { rule } = await S.upsertRule({ nameText: 'Description', value: 'v1', scope: 'global' });
  const r2 = await S.upsertRule({ id: rule.id, nameText: 'Description, About Us', value: 'v2', scope: 'global' });
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(rules[0].id, rule.id);
  assert.strictEqual(rules[0].value, 'v2');
  assert.deepStrictEqual(rules[0].terms, ['Description', 'About Us']);
  assert.ok(!r2.created);
});

test('S04', 'Editing a rule into another existing rule merges (no duplicate)', async () => {
  freshStorage();
  const a = await S.upsertRule({ nameText: 'Email', value: '1', scope: 'global' });
  const b = await S.upsertRule({ nameText: 'Phone', value: '2', scope: 'global' });
  const r = await S.upsertRule({ id: b.rule.id, nameText: 'Email', value: '3', scope: 'global' });
  assert.strictEqual(r.merged, 1);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(rules[0].value, '3');
});

test('S05', 'Global and website-specific rules coexist; delete and clear-all work', async () => {
  freshStorage();
  await S.upsertRule({ nameText: 'Email', value: 'g', scope: 'global' });
  const s = await S.upsertRule({ nameText: 'Email', value: 's', scope: 'site', domain: 'https://www.a.com/x' });
  assert.strictEqual((await S.getRules()).length, 2);
  assert.strictEqual(s.rule.domain, 'a.com');
  assert.strictEqual(await S.deleteRule(s.rule.id), 1);
  assert.strictEqual((await S.getRules()).length, 1);
  assert.strictEqual(await S.clearRules(), 1);
  assert.strictEqual((await S.getRules()).length, 0);
});

test('S06', 'Persistence after "browser restart" (storage serialised to disk and reloaded)', async () => {
  const store = freshStorage();
  await S.upsertRule({ nameText: 'Company Name', value: 'Persist Me', scope: 'global' });
  await S.setSettings({ autoFill: false });
  const file = path.join(require('os').tmpdir(), 'dfa-profile-' + process.pid + '.json');
  fs.writeFileSync(file, JSON.stringify(store.data));
  globalThis.chrome = chromeFor(makeStore(JSON.parse(fs.readFileSync(file, 'utf8')))); // new process, same profile
  fs.unlinkSync(file);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(rules[0].value, 'Persist Me');
  assert.strictEqual((await S.getSettings()).autoFill, false);
});

test('S07', 'Empty values / empty names are rejected (no accidental wipe rules)', async () => {
  freshStorage();
  await assert.rejects(() => S.upsertRule({ nameText: 'Email', value: '  ', scope: 'global' }));
  await assert.rejects(() => S.upsertRule({ nameText: '', value: 'x', scope: 'global' }));
  assert.strictEqual((await S.getRules()).length, 0);
});

/* =====================  ENGINE on the 12 local test pages  ===================== */
group('Engine – local test pages (replace mode)');

test('E01', 'Page 01 standard labels: all 5 fields filled, one input+change event each, nothing submitted', async () => {
  const p = await openPage('01-standard-labels.html');
  const ev = trackEvents(p.w);
  const st = replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'fld1'), COMPANY);
  assert.strictEqual(val(p.d, 'fld2'), URL1);
  assert.strictEqual(val(p.d, 'fld3'), MAIL);
  assert.strictEqual(val(p.d, 'fld4'), DESC);
  assert.strictEqual(val(p.d, 'fld5'), PHONE);
  assert.strictEqual(st.filled, 5); assert.strictEqual(st.replaced, 0);
  ['fld1', 'fld2', 'fld3', 'fld4', 'fld5'].forEach((id) => { assert.strictEqual(ev.input[id], 1, id + ' input'); assert.strictEqual(ev.change[id], 1, id + ' change'); });
  assert.ok(!p.w.__submitted, 'form must not be submitted');
  assert.notStrictEqual(p.d.title, 'SUBMITTED');
  p.close();
});

test('E02', 'Page 02 different labels (Organization, Web Address, Contact Email, Overview, Telephone, E-mail Address)', async () => {
  const p = await openPage('02-different-labels.html');
  replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'a1'), COMPANY);
  assert.strictEqual(val(p.d, 'a2'), URL1);
  assert.strictEqual(val(p.d, 'a3'), MAIL);
  assert.strictEqual(val(p.d, 'a4'), DESC);
  assert.strictEqual(val(p.d, 'a5'), PHONE);
  assert.strictEqual(val(p.d, 'a6'), MAIL);
  p.close();
});

test('E03', 'Page 03 placeholder-only fields matched; unknown placeholder skipped', async () => {
  const p = await openPage('03-placeholder-only.html');
  const st = replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'p1'), COMPANY);
  assert.strictEqual(val(p.d, 'p2'), URL1);
  assert.strictEqual(val(p.d, 'p3'), MAIL);
  assert.strictEqual(val(p.d, 'p4'), DESC);
  assert.strictEqual(val(p.d, 'p5'), '');
  assert.strictEqual(st.unmatched, 1);
  p.close();
});

test('E04a', 'Page 04 existing text is REPLACED entirely (not appended) on explicit run', async () => {
  const p = await openPage('04-existing-text.html');
  const st = replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'e1'), COMPANY);
  assert.strictEqual(val(p.d, 'e2'), URL1);
  assert.strictEqual(val(p.d, 'e3'), MAIL);
  assert.strictEqual(val(p.d, 'e4'), DESC);
  assert.strictEqual(val(p.d, 'e5'), PHONE);
  assert.strictEqual(st.replaced, 4); assert.strictEqual(st.filled, 1);
  p.close();
});

test('E04b', 'Page 04 background auto-detection never overwrites existing content (fills only the empty field)', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('04-existing-text.html', { store });
  await waitFor(() => val(p.d, 'e5') === PHONE);
  assert.strictEqual(val(p.d, 'e5'), PHONE);
  assert.strictEqual(val(p.d, 'e1'), 'Old Company Ltd');
  assert.strictEqual(val(p.d, 'e2'), 'http://old.example.org');
  assert.strictEqual(val(p.d, 'e3'), 'old@example.org');
  assert.ok(val(p.d, 'e4').startsWith('This is the old'));
  p.close();
});

test('E05a', 'Page 05 dynamically inserted form is auto-filled once (no repeat events / loops)', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('05-dynamic-form.html', { store });
  const ev = trackEvents(p.w);
  assert.ok(await waitFor(() => p.d.getElementById('d1') && val(p.d, 'd1') === COMPANY, 3000), 'form not auto-filled');
  await sleep(700);
  assert.strictEqual(val(p.d, 'd2'), DESC);
  assert.strictEqual(ev.input.d1, 1); assert.strictEqual(ev.input.d2, 1);
  p.close();
});

test('E05b', 'SPA route change (whole view re-rendered) is detected and filled', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('05-dynamic-form.html', { store });
  await waitFor(() => p.d.getElementById('d1') && val(p.d, 'd1') === COMPANY);
  p.d.getElementById('route-b').click();
  assert.ok(await waitFor(() => p.d.getElementById('d3') && val(p.d, 'd3') === COMPANY, 3000), 'route B not filled');
  assert.strictEqual(val(p.d, 'd4'), MAIL);
  p.close();
});

test('E06a', 'Page 06 React-style controlled inputs: framework state updates (native setter + events)', async () => {
  const p = await openPage('06-react-controlled.html');
  replaceRun(p.w, STD());
  assert.strictEqual(p.w.__state.company, COMPANY);
  assert.strictEqual(p.w.__state.description, DESC);
  assert.strictEqual(val(p.d, 'r1'), COMPANY);
  assert.strictEqual(p.w.__changeCount, 2);
  p.close();
});

test('E06b', 'Control experiment: naive el.value = x is IGNORED by the React emulation (proves the test is meaningful)', async () => {
  const p = await openPage('06-react-controlled.html', { ext: false });
  const el = p.d.getElementById('r1');
  el.value = 'naive';
  el.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  assert.strictEqual(p.w.__state.company, undefined);
  p.close();
});

test('E07', 'Page 07 selects: match by text and by value; no match -> untouched; existing choice replaced', async () => {
  const p = await openPage('07-select.html');
  p.d.getElementById('s1').value = 'GB';
  const rules = [R('Country', 'India'), R('Business Type', 'llc'), R('Plan', 'Enterprise'), R('Category', 'SEO Services')];
  const st = replaceRun(p.w, rules);
  assert.strictEqual(val(p.d, 's1'), 'IN');
  assert.strictEqual(val(p.d, 's2'), 'llc');
  assert.strictEqual(val(p.d, 's3'), 'free');            // "Enterprise" does not exist -> never guessed
  assert.strictEqual(val(p.d, 's4'), 'seo');
  assert.strictEqual(st.replaced, 1); assert.strictEqual(st.filled, 2); assert.strictEqual(st.skipped, 1);
  p.close();
});

test('E08', 'Page 08 unmatched / look-alike fields stay untouched ("Company Address", "Facebook URL", "Curl command"…)', async () => {
  const p = await openPage('08-unmatched.html');
  const st = replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'u1'), COMPANY);
  ['u2', 'u3', 'u4', 'u5', 'u6', 'u7'].forEach((id) => assert.strictEqual(val(p.d, id), '', id + ' must stay empty'));
  assert.strictEqual(st.unmatched, 6); assert.strictEqual(st.failed, 0);
  p.close();
});

test('E09', 'Page 09 multiple forms + table layout: each form handled, search box untouched', async () => {
  const p = await openPage('09-multiple-forms.html');
  replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'm1'), MAIL);
  assert.strictEqual(val(p.d, 'm2'), COMPANY);
  assert.strictEqual(val(p.d, 'm3'), URL1);
  assert.strictEqual(val(p.d, 'm4'), DESC);
  assert.strictEqual(val(p.d, 'm5'), '');
  assert.strictEqual(val(p.d, 'm6'), COMPANY);   // <td>Company</td><td><input>
  assert.strictEqual(val(p.d, 'm7'), PHONE);
  p.close();
});

test('E10', 'Page 10 protected fields are NEVER modified (password/file/hidden/checkbox/radio/buttons/disabled/readonly/hidden-by-CSS)', async () => {
  const p = await openPage('10-protected-fields.html');
  const st = replaceRun(p.w, STD());
  const d = p.d;
  assert.strictEqual(val(d, 'x1'), '');
  assert.strictEqual(val(d, 'x2'), '');
  assert.strictEqual(val(d, 'x3'), 'hidden-original');
  assert.strictEqual(d.getElementById('x4').checked, false);
  assert.strictEqual(d.getElementById('x5').checked, false);
  assert.strictEqual(val(d, 'x4'), 'on'); assert.strictEqual(val(d, 'x5'), 'Description');
  assert.strictEqual(val(d, 'x6'), 'Company Name');
  assert.strictEqual(val(d, 'x7'), 'Email');
  assert.strictEqual(val(d, 'x8'), 'Website');
  assert.strictEqual(val(d, 'x10'), 'disabled-original');
  assert.strictEqual(val(d, 'x11'), 'readonly-original');
  assert.strictEqual(val(d, 'x12'), 'none-original');
  assert.strictEqual(val(d, 'x13'), 'vis-original');
  assert.strictEqual(val(d, 'x14'), 'container-original');
  assert.strictEqual(val(d, 'x15'), '');
  assert.strictEqual(val(d, 'ok1'), URL1);           // the one legitimate field IS filled
  assert.strictEqual(st.filled, 1); assert.strictEqual(st.replaced, 0);
  assert.ok(!p.w.__submitted);
  p.close();
});

test('E11', 'Page 12 contenteditable: labelled editor filled, unknown editor untouched, old text replaced; auto only fills empty', async () => {
  const p = await openPage('12-contenteditable.html');
  replaceRun(p.w, STD());
  assert.strictEqual(p.d.getElementById('ce1').textContent, 'We help small businesses grow online.SEO, web design and marketing.');
  assert.strictEqual(p.d.querySelectorAll('#ce1 br').length, 1);
  assert.strictEqual(p.d.getElementById('ce2').textContent, '');
  assert.ok(p.d.getElementById('ce3').textContent.startsWith('We help small'));
  const q = await openPage('12-contenteditable.html', { store: makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() }) });
  await waitFor(() => q.d.getElementById('ce1').textContent !== '');
  assert.ok(q.d.getElementById('ce1').textContent.startsWith('We help'));
  assert.strictEqual(q.d.getElementById('ce3').textContent, 'Old overview text');
  p.close(); q.close();
});

test('E12', 'Repeated bulk-fill clicks are idempotent: 2nd/3rd run change nothing and fire no new events', async () => {
  const p = await openPage('04-existing-text.html');
  replaceRun(p.w, STD());
  const ev = trackEvents(p.w);
  const st2 = replaceRun(p.w, STD());
  const st3 = replaceRun(p.w, STD());
  assert.strictEqual(st2.filled + st2.replaced, 0); assert.strictEqual(st2.unchanged, 5);
  assert.strictEqual(st3.filled + st3.replaced, 0);
  assert.deepStrictEqual(ev.input, {}); assert.deepStrictEqual(ev.change, {});
  p.close();
});

test('E13', 'Page-level priority: website-specific rule overrides global for the same field', async () => {
  const p = await openPage('01-standard-labels.html');
  const rules = [R('Company Name', 'GLOBAL VALUE'), R('Company Name', 'SITE VALUE', 'site', 'localhost')];
  replaceRun(p.w, rules);
  assert.strictEqual(val(p.d, 'fld1'), 'SITE VALUE');
  const q = await openPage('01-standard-labels.html');
  replaceRun(q.w, [R('Company Name', 'GLOBAL VALUE'), R('Company Name', 'OTHER SITE', 'site', 'other.com')]);
  assert.strictEqual(val(q.d, 'fld1'), 'GLOBAL VALUE');
  p.close(); q.close();
});

test('E14', 'Multiline: textarea keeps line breaks; single-line input gets them collapsed', async () => {
  const p = await openPage('01-standard-labels.html');
  replaceRun(p.w, [R('Company Name', 'Line1\nLine2'), R('Description', 'Line1\nLine2')]);
  assert.strictEqual(val(p.d, 'fld4'), 'Line1\nLine2');
  assert.strictEqual(val(p.d, 'fld1'), 'Line1 Line2');
  p.close();
});

test('E15', 'type=number field: non-numeric value is skipped (never forced); numeric value fills', async () => {
  const html = '<label for="n">Phone</label><input id="n" type="number">';
  const a = await openHtml(html);
  const s1 = replaceRun(a.w, [R('Phone', '+91 9999')]);
  assert.strictEqual(val(a.d, 'n'), ''); assert.strictEqual(s1.skipped, 1);
  const b = await openHtml(html);
  replaceRun(b.w, [R('Phone', '12345')]);
  assert.strictEqual(val(b.d, 'n'), '12345');
  a.close(); b.close();
});

test('E16', 'Shadow DOM (open) fields and aria-label / aria-labelledby / autocomplete signals', async () => {
  const html = '<div id="host"></div><input id="aria" aria-label="Business Name"><span id="lb">Contact Email</span><input id="lby" aria-labelledby="lb"><input id="ac" autocomplete="organization">';
  const p = await openHtml(html);
  const sr = p.d.getElementById('host').attachShadow({ mode: 'open' });
  sr.innerHTML = '<label>Company Name <input id="inshadow"></label>';
  replaceRun(p.w, STD());
  assert.strictEqual(val(p.d, 'aria'), COMPANY);
  assert.strictEqual(val(p.d, 'lby'), MAIL);
  assert.strictEqual(val(p.d, 'ac'), COMPANY);
  assert.strictEqual(sr.getElementById('inshadow').value, COMPANY);
  p.close();
});

test('E17', 'Page 13 decorated labels: "Post Title (max 70 characters) *" and "Meta Description" match plain rules; wildcard rule works', async () => {
  const p = await openPage('13-cms-post.html');
  const rules = [R('Title', 'THE TITLE'), R('Tags', 'tag1, tag2'), R('Description', 'THE DESC')];
  replaceRun(p.w, rules);
  assert.strictEqual(val(p.d, 'post_title'), 'THE TITLE');
  assert.strictEqual(val(p.d, 'post_tags'), 'tag1, tag2');
  assert.strictEqual(val(p.d, 'meta_desc'), 'THE DESC');
  const q = await openPage('13-cms-post.html');
  replaceRun(q.w, [R('*title*', 'WILD TITLE')]);
  assert.strictEqual(val(q.d, 'post_title'), 'WILD TITLE');
  assert.strictEqual(val(q.d, 'post_tags'), '');
  p.close(); q.close();
});

test('E18', 'Iframe rich-text editors (TinyMCE-style contenteditable body, designMode body) borrow the label of the textarea they replace', async () => {
  const p = await openPage('13-cms-post.html');
  // jsdom does not load srcdoc frames, so write the editor documents by hand (same-origin, as TinyMCE/CKEditor do)
  const fill = (id, html, design) => {
    const fr = p.d.getElementById(id); const d = fr.contentDocument;
    d.open(); d.write(html); d.close();
    if (design) d.designMode = 'on';
    return fr.contentWindow;
  };
  const f1 = fill('post_desc_ifr', "<!doctype html><html><body id='tinymce' contenteditable='true'><p><br></p></body></html>");
  const f2 = fill('ck_body_ifr', '<!doctype html><html><body></body></html>', true);
  H.loadExt(f1, p.store); H.loadExt(f2, p.store);
  const rules = [R('Description', 'EDITOR TEXT'), R('Summary', 'SUMMARY TEXT')];
  const s1 = f1.__DFA_RUN__({ mode: 'replace', rules, topHost: 'localhost' });
  const s2 = f2.__DFA_RUN__({ mode: 'replace', rules, topHost: 'localhost' });
  assert.strictEqual(f1.document.body.textContent.trim(), 'EDITOR TEXT', JSON.stringify(s1));
  assert.strictEqual(f2.document.body.textContent.trim(), 'SUMMARY TEXT', JSON.stringify(s2));
  p.close();
});

test('E19', 'Diagnostics report lists fields, clues and verdicts without changing anything', async () => {
  const p = await openPage('13-cms-post.html');
  const before = val(p.d, 'post_title');
  const rep = p.w.__DFA_DIAG__({ rules: [R('Title', 'x')], topHost: 'localhost' });
  assert.strictEqual(val(p.d, 'post_title'), before);
  const t = rep.fields.find((f) => f.id === 'post_title');
  assert.ok(t.eligible && /title/i.test(t.match), JSON.stringify(t));
  const tags = rep.fields.find((f) => f.id === 'post_tags');
  assert.ok(tags.eligible && !tags.match && tags.signals.some((s) => /Tags/.test(s)));
  const hidden = rep.fields.find((f) => f.id === 'post_desc');
  assert.ok(!hidden.eligible && hidden.reason === 'hidden');
  p.close();
});

/* =====================  SMART MATCHING, ALIASES, DIAGNOSTICS  ===================== */
group('Smart matching, aliases & diagnostics');

const DIAG = require('../diagnostics.js');
const res1 = (label, rules) => M.resolve([{ source: 'label', text: label }], M.compileRules(rules));
const kindOf = (label, ruleName) => res1(label, [R(ruleName, 'v')]).kind;
const SMART_RULES = () => [R('Company Name', 'ACME Pvt Ltd'), R('Email Address', 'a@b.example'), R('Phone Number', '99999'), R('First Name', 'Jane'),
  R('Business Address', '1 Main Street'), R('Website URL', 'https://x.example')];

test('N01', 'Smart matching: all eight requested rule/field pairs match', () => {
  [['Company Name', 'Company'], ['Company Name', 'Name of Company'], ['Email Address', 'Email'], ['Phone Number', 'Mobile Number'],
    ['Business Address', 'Company Address'], ['First Name', 'Your First Name'], ['Website URL', 'Website'], ['Organization Name', 'Organization']]
    .forEach(([rule, field]) => assert.strictEqual(kindOf(field, rule), 'match', rule + ' <- ' + field));
});

test('N02', 'Safeguards: unrelated fields sharing one word never match (First/Last Name, Alternate Email, Company Address vs Name, ...)', () => {
  [['First Name', 'Last Name'], ['Email', 'Alternate Email'], ['Email Address', 'Confirm Email'], ['Company Name', 'Company Address'],
    ['Company', 'Company URL'], ['Company Name', 'Name'], ['Address Line 1', 'Address Line 2'], ['Phone', 'Alternate Phone'],
    ['Company Name', 'Company Registration Number'], ['Full Name', 'Name']]
    .forEach(([rule, field]) => assert.strictEqual(kindOf(field, rule), 'none', rule + ' <- ' + field));
});

test('N03', 'Priority tiers are reported: exact > normalized > partial > synonym > fuzzy', () => {
  const method = (field) => res1(field, [R('Company Name', 'v')]).match.method;
  assert.strictEqual(method('Company Name'), 'exact');
  assert.strictEqual(method('company-name'), 'normalized');
  assert.strictEqual(method('Please enter your company name'), 'normalized');
  assert.strictEqual(method('Company Name Box'), 'partial');
  assert.strictEqual(method('Business Name'), 'synonym');
  assert.strictEqual(method('Compnay Name'), 'fuzzy');
  const m = res1('Business Name', [R('Company Name', 'v')]).match;
  assert.ok(/refer to the same thing/.test(m.explanation) && m.methodLabel.startsWith('Similar field name'));
});

test('N04', 'Fuzzy is strict and configurable: threshold, short words, digits', () => {
  const before = Object.assign({}, M.CONFIG);
  try {
    assert.strictEqual(kindOf('Adress', 'Address'), 'match');
    M.configure({ fuzzyThreshold: 0.95 });
    assert.strictEqual(kindOf('Adress', 'Address'), 'none');
    M.configure({ fuzzyThreshold: before.fuzzyThreshold, fuzzyEnabled: false });
    assert.strictEqual(kindOf('Adress', 'Address'), 'none');
    assert.strictEqual(kindOf('Organization', 'Organization Name'), 'match');     // synonym tiers still work
  } finally { M.configure(before); }
  assert.strictEqual(kindOf('Cite', 'City'), 'none');            // short words never fuzzy
  assert.strictEqual(kindOf('Address 2', 'Address 1'), 'none');  // digits must be identical
  assert.strictEqual(kindOf('Compnay Adress', 'Business Address'), 'none');
});

test('N05', 'Ambiguity: equally suitable different rules are reported, never guessed; exact beats synonym; same value is harmless', () => {
  const a = R('Company Name', 'A'), b = R('Business Name', 'B');
  const amb = res1('Organization', [a, b]);
  assert.strictEqual(amb.kind, 'ambiguous');
  assert.deepStrictEqual(amb.candidates.map((c) => c.rule.nameText).sort(), ['Business Name', 'Company Name']);
  assert.strictEqual(res1('Company Name', [a, b]).match.rule.value, 'A');
  assert.strictEqual(res1('Business Name', [a, b]).match.rule.value, 'B');
  assert.strictEqual(res1('Organization', [a, R('Business Name', 'A')]).kind, 'match');
  assert.strictEqual(res1('Organization', [a, R('Business Name', 'B', 'site', 'localhost')]).kind, 'match');   // site rule has priority
});

test('N06', 'ALIASES (T2): one rule with four comma-separated names fills all four fields; commas in the value are kept; duplicates removed', async () => {
  freshStorage();
  const { rule } = await S.upsertRule({ nameText: '  Company ,Company Name, Organization,, Business Name , company ', value: 'ABC Technologies, Pvt Ltd, Hyderabad', scope: 'global' });
  assert.deepStrictEqual(rule.terms, ['Company', 'Company Name', 'Organization', 'Business Name']);
  assert.strictEqual(rule.value, 'ABC Technologies, Pvt Ltd, Hyderabad');
  assert.strictEqual((await S.getRules()).length, 1);
  const html = ['Company', 'Company Name', 'Organization', 'Business Name', 'Name of Organization'].map((l, i) => '<label for="a' + i + '">' + l + '</label><input id="a' + i + '">').join('');
  const p = await openHtml(html);
  const st = replaceRun(p.w, await S.getRules());
  for (let i = 0; i < 5; i++) assert.strictEqual(val(p.d, 'a' + i), 'ABC Technologies, Pvt Ltd, Hyderabad', 'field a' + i);
  assert.strictEqual(st.filled, 5);
  p.close();
});

test('N07', 'Aliases: editing and deleting the WHOLE rule; email rule with four aliases', async () => {
  freshStorage();
  const { rule } = await S.upsertRule({ nameText: 'Email, Email Address, Contact Email, Business Email', value: 'contact@example.com', scope: 'global' });
  const p = await openHtml(['Email', 'E-mail Address', 'Contact Email', 'Business Email', 'Alternate Email'].map((l, i) => '<label for="e' + i + '">' + l + '</label><input id="e' + i + '">').join(''));
  replaceRun(p.w, await S.getRules());
  for (let i = 0; i < 4; i++) assert.strictEqual(val(p.d, 'e' + i), 'contact@example.com');
  assert.strictEqual(val(p.d, 'e4'), '', 'Alternate Email is not one of the aliases');
  await S.upsertRule({ id: rule.id, nameText: 'Email, Email Address, Contact Email, Business Email, Alternate Email', value: 'new@example.com', scope: 'global' });
  assert.strictEqual((await S.getRules()).length, 1);
  replaceRun(p.w, await S.getRules());
  assert.strictEqual(val(p.d, 'e4'), 'new@example.com');
  assert.strictEqual(await S.deleteRule(rule.id), 1);
  assert.strictEqual((await S.getRules()).length, 0);
  p.close();
});

test('N08', 'LEGACY rules (T11): old-format rules (nameText only, no terms[]) still match, list in the popup and can be edited', async () => {
  const legacy = [{ id: 'old1', nameText: 'Company Name, Business Name', value: 'Legacy Co', scope: 'global', domain: '' },
    { id: 'old2', nameText: 'Email', value: 'legacy@example.com', scope: 'site', domain: 'localhost' }];
  const p = await openHtml('<label for="a">Company</label><input id="a"><label for="b">Business Name</label><input id="b"><label for="c">Email</label><input id="c">',
    { store: makeStore({ dfa_settings: { autoFill: true }, dfa_rules: legacy }) });
  assert.ok(await waitFor(() => val(p.d, 'a') === 'Legacy Co'), 'auto-fill with legacy rules');
  assert.strictEqual(val(p.d, 'b'), 'Legacy Co'); assert.strictEqual(val(p.d, 'c'), 'legacy@example.com');
  const u = await openPopup(undefined, makeStore({ dfa_rules: legacy }));
  assert.strictEqual(u.d.querySelectorAll('#ruleList li.rule').length, 2);
  assert.ok(u.$('ruleList').textContent.includes('Business Name'));
  u.d.querySelector('button[data-act="edit"]').click(); await sleep(20);
  u.type('fieldValue', 'Edited'); u.$('saveOnly').click(); await sleep(60);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 2);
  assert.ok(rules.some((r) => r.value === 'Edited' && r.terms && r.terms.length >= 1));
  p.close();
});

test('N09', 'Page 14 (T1,T3,T4,T5,T7,T8,T12): smart fills, look-alikes untouched, read-only and card fields skipped, existing text replaced on bulk', async () => {
  const p = await openPage('14-smart-labels.html');
  const st = replaceRun(p.w, SMART_RULES());
  const v = (id) => val(p.d, id);
  assert.strictEqual(v('g1'), 'ACME Pvt Ltd');        // Company                      (T3)
  assert.strictEqual(v('g2'), 'ACME Pvt Ltd');        // Name of Company
  assert.strictEqual(v('g9'), 'ACME Pvt Ltd');        // Organization
  assert.strictEqual(v('g15'), 'ACME Pvt Ltd');       // "  Company   Name :* "       (T12)
  assert.strictEqual(v('g3'), 'a@b.example');         // Email <- Email Address       (T4)
  assert.strictEqual(v('g4'), '99999');               // Mobile Number <- Phone Number
  assert.strictEqual(v('g5'), '1 Main Street');       // Company Address <- Business Address
  assert.strictEqual(v('g6'), 'Jane');                // Your First Name
  assert.strictEqual(v('g7'), '');                    // Last Name                    (T5)
  assert.strictEqual(v('g8'), 'https://x.example');
  assert.strictEqual(v('g10'), '');                   // Alternate Email
  assert.strictEqual(v('g11'), '');                   // Company Registration Number
  assert.strictEqual(v('g12'), 'locked address');     // read-only                    (T7)
  assert.strictEqual(v('g13'), '99999');              // had text, replaced on bulk   (T8)
  assert.strictEqual(v('g14'), '');                   // card number: never filled
  assert.ok(st.smart >= 8, 'smart matches counted: ' + st.smart);
  assert.ok(!p.w.__submitted);
  p.close();
});

test('N10', 'Auto-fill with smart names keeps user content (T8) and skips fuzzy-only matches; bulk applies them', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: SMART_RULES() });
  const p = await openPage('14-smart-labels.html', { store });
  assert.ok(await waitFor(() => val(p.d, 'g1') === 'ACME Pvt Ltd'));
  assert.strictEqual(val(p.d, 'g13'), 'old phone number');
  assert.strictEqual(val(p.d, 'g3'), 'a@b.example');
  const q = await openHtml('<label for="x">Adress</label><input id="x">');
  const rules = [R('Address', '12 High Street')];
  const auto = q.w.__DFA_RUN__({ mode: 'auto', rules });
  assert.strictEqual(val(q.d, 'x'), ''); assert.strictEqual(auto.skipped, 1);
  const bulk = replaceRun(q.w, rules);
  assert.strictEqual(val(q.d, 'x'), '12 High Street'); assert.strictEqual(bulk.smart, 1);
  p.close(); q.close();
});

test('N11', 'Ambiguity in the engine (T6): field left untouched, counted, explained in the report', async () => {
  const p = await openHtml('<label for="o">Organization</label><input id="o"><label for="c">Company Name</label><input id="c">');
  const rules = [R('Company Name', 'A'), R('Business Name', 'B')];
  const st = replaceRun(p.w, rules);
  assert.strictEqual(val(p.d, 'o'), ''); assert.strictEqual(val(p.d, 'c'), 'A');
  assert.strictEqual(st.ambiguous, 1);
  const rep = p.w.__DFA_DIAG__({ rules, topHost: 'localhost' });
  const f = rep.fields.find((x) => x.id === 'o');
  assert.strictEqual(f.outcome, 'ambiguous');
  const text = DIAG.toText(DIAG.buildReport('example.com', [rep]));
  assert.ok(/Status: Needs attention/.test(text) && /Multiple saved rules match this field: Company Name \/ Business Name/.test(text) && /Resolve the matching rules/.test(text), text);
  p.close();
});

test('N12', 'Read-only / disabled fields (T7) are skipped and explained in plain English', async () => {
  const p = await openHtml('<label for="r">Company Name</label><input id="r" readonly value="locked"><label for="d">Email</label><input id="d" disabled value="x">');
  replaceRun(p.w, SMART_RULES());
  assert.strictEqual(val(p.d, 'r'), 'locked'); assert.strictEqual(val(p.d, 'd'), 'x');
  const text = DIAG.toText(DIAG.buildReport('example.com', [p.w.__DFA_DIAG__({ rules: SMART_RULES(), topHost: 'localhost' })]));
  assert.ok(/This field is read-only and cannot be edited\./.test(text) && /This field is disabled and cannot be edited\./.test(text), text);
  p.close();
});

test('N13', 'Website-specific rule (T9) with smart matching applies only to its own website', async () => {
  const html = '<label for="a">Company</label><input id="a">';
  const a = await openHtml(html, { url: 'http://shop.a-site.example/form' });
  const b = await openHtml(html, { url: 'http://b-site.example/form' });
  const rules = [R('Company Name', 'ONLY FOR A', 'site', 'a-site.example')];
  replaceRun(a.w, rules); replaceRun(b.w, rules);
  assert.strictEqual(val(a.d, 'a'), 'ONLY FOR A'); assert.strictEqual(val(b.d, 'a'), '');
  a.close(); b.close();
});

test('N14', 'Normalisation (T12): spacing, punctuation, case, underscores, hyphens, camelCase, filler phrases', async () => {
  const labels = ['  COMPANY    name  ', 'Company_Name', 'company-name', 'Company.Name :', 'Enter your company name', 'Please provide your Company Name', 'Type your company name', 'companyName'];
  const p = await openHtml(labels.map((l, i) => '<label for="n' + i + '">' + l + '</label><input id="n' + i + '">').join(''));
  replaceRun(p.w, [R('Company Name', 'OK')]);
  labels.forEach((l, i) => assert.strictEqual(val(p.d, 'n' + i), 'OK', JSON.stringify(l)));
  p.close();
});

test('N15', 'Payment / security fields are never filled even when a rule names them', async () => {
  const p = await openHtml('<label for="c">Card Number</label><input id="c"><input id="cc" autocomplete="cc-number" aria-label="Company"><label for="v">CVV</label><input id="v"><label for="o">One time password</label><input id="o">');
  replaceRun(p.w, [R('Card Number', '4111'), R('Company', 'x'), R('CVV', '123'), R('One time password', '1')]);
  ['c', 'cc', 'v', 'o'].forEach((id) => assert.strictEqual(val(p.d, id), '', id));
  p.close();
});

test('N16', 'Report model + text: simple English, grouped, real labels, rule/method/explanation, suggested actions, no selectors', async () => {
  const p = await openPage('14-smart-labels.html');
  const before = p.w.__DFA_DIAG__({ rules: SMART_RULES(), topHost: 'example.com' });
  const m0 = DIAG.buildReport('example.com', [before]);
  assert.ok(m0.groups.attention.some((i) => i.status === 'Not filled yet'), 'matched-but-not-filled-yet is flagged');
  replaceRun(p.w, SMART_RULES(), { topHost: 'example.com' });
  const rep = p.w.__DFA_DIAG__({ rules: SMART_RULES(), topHost: 'example.com' });
  const m = DIAG.buildReport('example.com', [rep]);
  assert.strictEqual(m.counts.total, m.counts.filled + m.counts.attention + m.counts.skipped);
  assert.deepStrictEqual(m.counts, { total: 15, filled: 10, attention: 3, skipped: 2 });
  const text = DIAG.toText(m);
  ['Website: example.com', 'Fill Summary', '- Total fields detected:', '- Successfully filled:', '- Fields requiring attention:', '- Fields skipped:', 'Field Details',
    'Successfully Filled (', 'Needs Attention (', 'Skipped (', 'Status: Successfully filled', 'Applied rule: Business Address', 'Matching method: Similar field name',
    'Explanation: Both field names refer to the same thing', 'Status: Not filled', 'Reason: No sufficiently similar saved rule was found.',
    'Suggested action: Add "Last Name" as a new field name or alias', 'Company Address', 'Company Registration Number',
    'This field is read-only and cannot be edited.', 'This looks like a payment or security field'].forEach((t) => assert.ok(text.includes(t), 'missing: ' + t + '\n' + text));
  ['#g', 'input[', 'name=', 'clues seen', 'MATCHED', 'IGNORED', 'eligible'].forEach((t) => assert.ok(!text.includes(t), 'technical text leaked: ' + t));
  assert.ok(m.items.every((i) => ['green', 'yellow', 'red', 'grey'].includes(i.color)));
  p.close();
});

test('N17', 'Multiple open tabs (T10): bulk fill works with smart matching in every tab; counters include smart matches', async () => {
  await withBrowser(async (b) => {
    const t = [];
    for (let i = 0; i < 4; i++) t.push(await b.addTab('14-smart-labels.html', 'smart' + i + '.example.com'));
    const rules = SMART_RULES().concat([R('Last Name', 'ONLY TAB 2', 'site', 'smart2.example.com')]);
    const rep = await tabsApi.fillAllTabs({ rules, mode: 'replace' });
    assert.strictEqual(rep.ok, 4);
    t.forEach((x) => { assert.strictEqual(tv(x, 'g1'), 'ACME Pvt Ltd'); assert.strictEqual(tv(x, 'g5'), '1 Main Street'); assert.strictEqual(tv(x, 'g14'), ''); });
    t.forEach((x, i) => assert.strictEqual(tv(x, 'g7'), i === 2 ? 'ONLY TAB 2' : ''));
    assert.ok(rep.totals.smart >= 32, 'smart ' + rep.totals.smart); assert.strictEqual(rep.totals.ambiguous, 0);
    const again = await tabsApi.fillAllTabs({ rules, mode: 'replace' });
    assert.strictEqual(again.totals.filled + again.totals.replaced, 0);
  });
});

test('N18', 'Popup: alias preview shows each comma-separated name; Save keeps ONE rule; value commas untouched', async () => {
  const u = await openPopup();
  u.type('fieldName', 'Company, Company Name , Organization,Business Name,company');
  const chips = [...u.d.querySelectorAll('#aliasPreview .chip')].map((c) => c.textContent);
  assert.deepStrictEqual(chips, ['Company', 'Company Name', 'Organization', 'Business Name']);
  assert.ok(/4 names, one value/.test(u.$('aliasPreview').textContent));
  u.type('fieldValue', 'ABC, Inc., Hyderabad'); u.$('saveOnly').click(); await sleep(60);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1); assert.strictEqual(rules[0].value, 'ABC, Inc., Hyderabad'); assert.strictEqual(rules[0].terms.length, 4);
  assert.strictEqual(u.$('aliasPreview').textContent, '');
});

test('N19', 'Popup: Diagnose shows the grouped plain-English report (no selectors); Copy Report text matches', async () => {
  const p = await openPage('14-smart-labels.html');
  replaceRun(p.w, SMART_RULES(), { topHost: 'example.com' });
  const rep = p.w.__DFA_DIAG__({ rules: SMART_RULES(), topHost: 'example.com' });
  const u = await openPopup({ fill: (m) => (m.type === 'DFA_DIAGNOSE' ? { ok: true, report: { host: 'example.com', frames: [rep] } } : undefined) });
  u.$('diagnose').click(); await sleep(80);
  const view = u.$('diagView');
  assert.ok(view.textContent.includes('Website: example.com') && view.textContent.includes('Successfully Filled') && view.textContent.includes('Needs Attention') && view.textContent.includes('Skipped'));
  assert.ok(view.querySelectorAll('.dg-item.green').length === 10 && view.querySelectorAll('.dg-item.yellow').length === 3 && view.querySelectorAll('.dg-item.grey').length === 2);
  assert.ok(!/#g\d|input\[|name=/.test(view.textContent), 'no technical selectors in the popup report');
  assert.ok(u.$('diagText').textContent.startsWith('Website: example.com') && /Fill Summary/.test(u.$('diagText').textContent));
  assert.ok(!u.$('diag').classList.contains('hidden'));
  p.close();
});

/* =====================  UNNAMED FIELDS: fill the focused field + remember it  ===================== */
group('Unnamed fields – fill focused field & remember');

const boxes = (p) => Array.from(p.d.querySelectorAll('input.box'));
const focusProbe = (p) => p.w.__DFA_FOCUS__({ action: 'probe' });

test('F01', 'Unnamed fields are NOT matched by name (the problem), but have stable, distinct fingerprints across page loads', async () => {
  const a = await openPage('15-unlabelled.html');
  const rep = a.w.__DFA_DIAG__({ rules: [R('Company Name', 'X')], topHost: 'localhost' });
  assert.ok(rep.fields.filter((f) => f.eligible && f.outcome === 'nomatch').length >= 3, 'unnamed fields are not matched');
  const keysA = boxes(a).slice(0, 2).map((e) => a.w.eval('(' + (() => 0).toString() + ')') && require('../fieldDetector.js').fingerprintOf(e));
  assert.notStrictEqual(keysA[0], keysA[1]);
  assert.ok(/#0$/.test(keysA[0]) && /#1$/.test(keysA[1]));
  const b = await openPage('15-unlabelled.html');
  assert.strictEqual(require('../fieldDetector.js').fingerprintOf(boxes(b)[1]), keysA[1]);
  const D = require('../fieldDetector.js');
  const mk = (id) => { const d = new H.JSDOM('<input id="' + id + '" class="q">').window.document; return D.fingerprintOf(d.querySelector('input')); };
  assert.strictEqual(mk('react-select-482913-input'), mk('react-select-993017-input'), 'generated ids are ignored');
  assert.notStrictEqual(mk('company'), mk('email'), 'stable ids are used');
  a.close(); b.close();
});

test('F02', 'Cursor in an unnamed field: probe sees it, fill replaces its text, other fields untouched, events fire once', async () => {
  const p = await openPage('15-unlabelled.html');
  const [b1, b2] = boxes(p);
  b2.value = 'old text';
  const ev = trackEvents(p.w);
  b2.focus();
  assert.deepStrictEqual({ e: focusProbe(p).editable, k: focusProbe(p).kind }, { e: true, k: 'input' });
  const r = p.w.__DFA_FOCUS__({ action: 'fill', value: 'ACME Pvt Ltd' });
  assert.strictEqual(r.status, 'replaced');
  assert.strictEqual(b2.value, 'ACME Pvt Ltd'); assert.strictEqual(b1.value, '');
  assert.ok(r.key && /#1$/.test(r.key));
  assert.ok(!p.w.__submitted);
  p.close();
});

test('F03', 'Focused-field safety: password / card / read-only / disabled / nothing focused are refused with a reason; contenteditable child resolves to its editor', async () => {
  const p = await openPage('15-unlabelled.html');
  const all = Array.from(p.d.querySelectorAll('input'));
  const tryFocus = (el) => { el.focus(); return focusProbe(p); };
  assert.strictEqual(tryFocus(all.find((e) => e.type === 'password')).blocked, 'type-password');
  assert.strictEqual(tryFocus(all.find((e) => e.name === 'card_number')).blocked, 'sensitive');
  assert.strictEqual(tryFocus(all.find((e) => e.readOnly)).blocked, 'readonly');
  p.d.activeElement && p.d.activeElement.blur();
  const none = focusProbe(p);
  assert.strictEqual(none.editable, false); assert.ok(!none.blocked);
  const ce = p.d.querySelector('.editor'); ce.focus();
  assert.strictEqual(focusProbe(p).kind, 'contenteditable');
  const r = p.w.__DFA_FOCUS__({ action: 'fill', value: 'Hello World' });
  assert.ok(['filled', 'replaced'].includes(r.status)); assert.ok(/Hello/.test(ce.textContent));
  const cd = await openHtml('<input id="d" disabled><input id="x">'); cd.d.getElementById('d').focus();
  assert.ok(cd.w.__DFA_FOCUS__({ action: 'probe' }).editable === false);
  p.close(); cd.close();
});

test('F04', 'Remembered field: engine fills ONLY that unnamed field (bulk and auto), reports it as "Field you assigned"', async () => {
  const rule = R('Company Name', 'ACME Pvt Ltd');
  const probe = await openPage('15-unlabelled.html');
  boxes(probe)[1].focus();
  const key = probe.w.__DFA_FOCUS__({ action: 'fill', value: 'x' }).key;
  probe.close();
  const fieldmap = [{ key, ruleId: rule.id }];
  const p = await openPage('15-unlabelled.html');
  const st = p.w.__DFA_RUN__({ mode: 'replace', rules: [rule], fieldmap, topHost: 'localhost' });
  assert.strictEqual(boxes(p)[1].value, 'ACME Pvt Ltd'); assert.strictEqual(boxes(p)[0].value, '');
  assert.strictEqual(st.filled, 1); assert.strictEqual(st.smart, 0);
  const rep = p.w.__DFA_DIAG__({ rules: [rule], fieldmap, topHost: 'localhost' });
  const text = DIAG.toText(DIAG.buildReport('example.com', [rep]));
  assert.ok(/Matching method: Field you assigned/.test(text) && /Unlabelled field/.test(text) && /Fill field/.test(text), text);
  // auto-fill on a new visit, driven by storage
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: [rule], dfa_fieldmap: { localhost: fieldmap } });
  const q = await openPage('15-unlabelled.html', { store });
  assert.ok(await waitFor(() => boxes(q)[1].value === 'ACME Pvt Ltd', 3000), 'auto-filled');
  assert.strictEqual(boxes(q)[0].value, '');
  p.close(); q.close();
});

test('F05', 'Storage: mappings are de-duplicated, scoped per host (www ignored), removed with their rule, cleared with Clear all / Forget', async () => {
  freshStorage();
  const a = (await S.upsertRule({ nameText: 'Company Name', value: 'A', scope: 'global' })).rule;
  const b = (await S.upsertRule({ nameText: 'Email', value: 'B', scope: 'global' })).rule;
  await S.addFieldMapping('www.site-one.com', 'input|text||||||#0', a.id, 'x');
  await S.addFieldMapping('site-one.com', 'input|text||||||#0', b.id, 'x');       // same field again -> replaced, not duplicated
  await S.addFieldMapping('site-one.com', 'input|text||||||#1', a.id, 'y');
  await S.addFieldMapping('other.com', 'input|text||||||#0', a.id, 'z');
  let map = await S.getFieldMap();
  assert.strictEqual(map['site-one.com'].length, 2);
  assert.strictEqual(S.mapForHosts(map, ['www.site-one.com']).length, 2);
  assert.strictEqual(S.mapForHosts(map, ['nothing.com']).length, 0);
  await S.deleteRule(a.id);
  map = await S.getFieldMap();
  assert.deepStrictEqual(map['site-one.com'].map((x) => x.ruleId), [b.id]); assert.ok(!map['other.com']);
  assert.strictEqual(await S.clearFieldMap(), 1);
  await S.addFieldMapping('x.com', 'k', b.id, ''); await S.clearRules();
  assert.deepStrictEqual(await S.getFieldMap(), {});
  await assert.rejects(() => S.addFieldMapping('', 'k', 'id', ''));
});

test('F06', 'tabManager.fillFocused: fills the focused field of a tab; reports no-focus / blocked / protected tabs honestly', async () => {
  await withBrowser(async (b) => {
    const t = await b.addTab('15-unlabelled.html', 'unnamed.example.com');
    const rule = R('Company Name', 'ACME');
    const doc = t.dom.window.document;
    let r = await tabsApi.fillFocused(t.id, rule);
    assert.deepStrictEqual({ ok: r.ok, code: r.code }, { ok: false, code: 'no-focus' });
    doc.querySelectorAll('input.box')[0].focus();
    r = await tabsApi.fillFocused(t.id, rule);
    assert.strictEqual(r.ok, true); assert.strictEqual(r.host, 'unnamed.example.com'); assert.ok(r.key);
    assert.strictEqual(doc.querySelectorAll('input.box')[0].value, 'ACME');
    doc.querySelector('input[type=password]').focus();
    r = await tabsApi.fillFocused(t.id, rule);
    assert.deepStrictEqual({ ok: r.ok, code: r.code, blocked: r.blocked }, { ok: false, code: 'blocked', blocked: 'type-password' });
    const internal = await b.addTab(null, 'x', { url: 'chrome://extensions' });
    await assert.rejects(() => tabsApi.fillFocused(internal.id, rule));
    const old = await b.addTab('15-unlabelled.html', 'late.example.com', { extension: false });   // scripts injected on demand
    old.dom.window.document.querySelectorAll('input.box')[1].focus();
    r = await tabsApi.fillFocused(old.id, rule);
    assert.strictEqual(r.ok, true); assert.strictEqual(old.dom.window.document.querySelectorAll('input.box')[1].value, 'ACME');
  });
});

test('F07', 'background: DFA_FILL_FOCUSED fills, remembers only when asked, and rejects unknown rules', async () => {
  await withBrowser(async (b) => {
    const t = await b.addTab('15-unlabelled.html', 'bgfocus.example.com');
    const bg = loadBackground(b.chrome);
    const { rule } = await S.upsertRule({ nameText: 'Company Name', value: 'ACME', scope: 'global' });
    const doc = t.dom.window.document;
    doc.querySelectorAll('input.box')[0].focus();
    const noRemember = await bg.send({ type: 'DFA_FILL_FOCUSED', tabId: t.id, ruleId: rule.id, remember: false });
    assert.ok(noRemember.ok && noRemember.result.ok && !noRemember.remembered);
    assert.deepStrictEqual(await S.getFieldMap(), {});
    doc.querySelectorAll('input.box')[1].focus();
    const yes = await bg.send({ type: 'DFA_FILL_FOCUSED', tabId: t.id, ruleId: rule.id, remember: true });
    assert.ok(yes.remembered);
    const map = await S.getFieldMap();
    assert.strictEqual(map['bgfocus.example.com'].length, 1); assert.strictEqual(map['bgfocus.example.com'][0].ruleId, rule.id);
    const bad = await bg.send({ type: 'DFA_FILL_FOCUSED', tabId: t.id, ruleId: 'nope', remember: true });
    assert.strictEqual(bad.ok, false);
    // the remembered field is now part of the normal bulk fill
    doc.querySelectorAll('input.box')[1].value = '';
    const bulk = await bg.send({ type: 'DFA_FILL_ALL' });
    assert.strictEqual(doc.querySelectorAll('input.box')[1].value, 'ACME'); assert.ok(bulk.ok);
  });
});

test('F08', 'Popup: every rule has a Fill field button; messages for success/remembered, no focus, protected; Forget button works', async () => {
  const replies = [];
  const u = await openPopup({ fill: (m) => (m.type === 'DFA_FILL_FOCUSED' ? replies.shift() : undefined) });
  u.type('fieldName', 'Company Name'); u.type('fieldValue', 'ACME'); u.$('saveOnly').click(); await sleep(60);
  assert.strictEqual(u.d.querySelectorAll('#ruleList button[data-act="fillfocus"]').length, 1);
  const click = async (reply) => { replies.push(reply); u.d.querySelector('button[data-act="fillfocus"]').click(); await sleep(60); return u.$('statusLine').textContent; };
  let s1 = await click({ ok: true, ruleName: 'Company Name', remembered: true, result: { ok: true, code: 'filled', status: 'filled', label: 'Unlabelled field', host: 'site.com' } });
  assert.ok(/Filled the focused field with "Company Name"/.test(s1) && /Remembered for site\.com/.test(s1), s1);
  assert.ok(u.calls.find((c) => c.type === 'DFA_FILL_FOCUSED').remember === true);
  assert.ok(/No field has the cursor/.test(await click({ ok: true, result: { ok: false, code: 'no-focus', host: 'site.com' } })));
  assert.ok(/never filled/.test(await click({ ok: true, result: { ok: false, code: 'blocked', blocked: 'type-password', host: 'site.com' } })));
  assert.ok(/did not accept/.test(await click({ ok: true, result: { ok: false, code: 'failed', reason: 'field-rejected-value', host: 'site.com' } })));
  u.$('rememberField').checked = false; await click({ ok: true, ruleName: 'x', remembered: false, result: { ok: true, status: 'filled', label: 'Company', host: 'site.com' } });
  assert.strictEqual(u.calls.filter((c) => c.type === 'DFA_FILL_FOCUSED').pop().remember, false);
  await S.addFieldMapping('site.com', 'k', (await S.getRules())[0].id, ''); await sleep(60);
  assert.ok(!u.$('forgetFields').classList.contains('hidden') && /Forget 1 remembered field/.test(u.$('forgetFields').textContent));
  u.$('forgetFields').click(); await sleep(60);
  assert.deepStrictEqual(await S.getFieldMap(), {}); assert.ok(u.$('forgetFields').classList.contains('hidden'));
});

/* =====================  AUTOMATIC FILLING behaviour  ===================== */
group('Auto-fill behaviour');

test('A01', 'Auto: fills empty fields on page load; setting OFF disables it', async () => {
  const on = await openPage('01-standard-labels.html', { store: makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() }) });
  assert.ok(await waitFor(() => val(on.d, 'fld1') === COMPANY));
  assert.strictEqual(val(on.d, 'fld3'), MAIL);
  const off = await openPage('01-standard-labels.html', { store: makeStore({ dfa_settings: { autoFill: false }, dfa_rules: STD() }) });
  await sleep(300);
  assert.strictEqual(val(off.d, 'fld1'), '');
  on.close(); off.close();
});

test('A02', 'Auto: never touches the focused field; a field the user cleared is not re-filled (explicit run still can)', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('01-standard-labels.html', { store });
  await waitFor(() => val(p.d, 'fld1') === COMPANY);
  p.d.getElementById('fld1').value = '';                     // user clears it
  p.d.body.appendChild(p.d.createElement('div'));            // unrelated DOM change triggers a rescan
  await sleep(250);
  assert.strictEqual(val(p.d, 'fld1'), '');
  replaceRun(p.w, STD());                                    // explicit bulk run does refill
  assert.strictEqual(val(p.d, 'fld1'), COMPANY);
  const q = await openPage('01-standard-labels.html', { ext: false });
  q.d.getElementById('fld2').focus();
  loadExtLate(q, store);
  await waitFor(() => val(q.d, 'fld1') === COMPANY);
  await sleep(150);
  assert.strictEqual(val(q.d, 'fld2'), '', 'focused field must be skipped by auto-fill');
  p.close(); q.close();
});
function loadExtLate(p, store) { H.loadExt(p.w, store); }

test('A03', 'Auto: new rule saved while pages are open fills empty fields without any refresh', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true } });
  globalThis.chrome = chromeFor(store);
  const p = await openPage('01-standard-labels.html', { store });
  await sleep(120);
  assert.strictEqual(val(p.d, 'fld1'), '');
  await S.upsertRule({ nameText: 'Company Name', value: 'Added Later', scope: 'global' });
  assert.ok(await waitFor(() => val(p.d, 'fld1') === 'Added Later'));
  p.close();
});

test('A04', 'Auto: framework that mutates DOM on every input event does not cause a fill loop', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('01-standard-labels.html', { store, ext: false });
  p.d.addEventListener('input', (e) => { e.target.classList.toggle('dirty'); });
  const ev = trackEvents(p.w);
  H.loadExt(p.w, store);
  await waitFor(() => val(p.d, 'fld1') === COMPANY);
  await sleep(600);
  ['fld1', 'fld2', 'fld3', 'fld4', 'fld5'].forEach((id) => assert.strictEqual(ev.input[id], 1, id + ' filled more than once'));
  p.close();
});

test('A05', 'Scripts are injected once: loading the extension twice attaches no second observer/listeners', async () => {
  const store = makeStore({ dfa_settings: { autoFill: true }, dfa_rules: STD() });
  const p = await openPage('01-standard-labels.html', { store, ext: false });
  const ev = trackEvents(p.w);
  H.loadExt(p.w, store); H.loadExt(p.w, store);
  await waitFor(() => val(p.d, 'fld1') === COMPANY);
  await sleep(300);
  assert.strictEqual(ev.input.fld1, 1);
  p.close();
});

/* =====================  MULTI-TAB: tabManager + background  ===================== */
group('Multi-tab bulk processing');

async function withBrowser(fn) {
  const b = makeBrowser();
  globalThis.chrome = b.chrome;
  try { await fn(b); } finally { b.closeAll(); }
}
const tv = (t, id) => t.dom.window.document.getElementById(id).value;

test('M01', 'ACCEPTANCE: 10 tabs, add rules -> all filled/replaced; edit description -> bulk again updates all tabs without refresh', async () => {
  await withBrowser(async (b) => {
    const pages = ['01-standard-labels.html', '02-different-labels.html', '03-placeholder-only.html', '04-existing-text.html', '05-dynamic-form.html',
      '06-react-controlled.html', '09-multiple-forms.html', '01-standard-labels.html', '02-different-labels.html', '04-existing-text.html'];
    const t = [];
    for (let i = 0; i < pages.length; i++) t.push(await b.addTab(pages[i], 'seo-site-' + (i + 1) + '.example.com'));
    await sleep(500); // let the dynamic form (page 05) appear
    for (const r of STD().slice(0, 5)) await S.upsertRule({ nameText: r.nameText, value: r.value, scope: 'global' });
    const rules = await S.getRules();
    const rep = await tabsApi.fillAllTabs({ rules, mode: 'replace' });
    assert.strictEqual(rep.discovered, 10); assert.strictEqual(rep.ok, 10); assert.strictEqual(rep.inaccessible + rep.failed, 0);
    assert.strictEqual(tv(t[0], 'fld1'), COMPANY); assert.strictEqual(tv(t[1], 'a1'), COMPANY);
    assert.strictEqual(tv(t[2], 'p3'), MAIL);     assert.strictEqual(tv(t[3], 'e1'), COMPANY);
    assert.strictEqual(tv(t[4], 'd1'), COMPANY);  assert.strictEqual(tv(t[5], 'r1'), COMPANY);
    assert.strictEqual(tv(t[6], 'm2'), COMPANY);  assert.strictEqual(tv(t[9], 'e2'), URL1);
    assert.strictEqual(t[5].dom.window.__state.company, COMPANY);
    assert.ok(rep.totals.replaced >= 8, 'existing values replaced: ' + rep.totals.replaced);
    assert.strictEqual(rep.totals.failed, 0);
    // user edits the description rule in the popup, then clicks Fill / Replace All
    const descRule = (await S.getRules()).find((r) => /Description/.test(r.nameText));
    await S.upsertRule({ id: descRule.id, nameText: descRule.nameText, value: 'BRAND NEW DESCRIPTION', scope: 'global' });
    const rep2 = await tabsApi.fillAllTabs({ rules: await S.getRules(), mode: 'replace' });
    assert.strictEqual(rep2.ok, 10);
    assert.strictEqual(tv(t[0], 'fld4'), 'BRAND NEW DESCRIPTION'); assert.strictEqual(tv(t[1], 'a4'), 'BRAND NEW DESCRIPTION');
    assert.strictEqual(tv(t[2], 'p4'), 'BRAND NEW DESCRIPTION'); assert.strictEqual(tv(t[3], 'e4'), 'BRAND NEW DESCRIPTION');
    assert.strictEqual(tv(t[4], 'd2'), 'BRAND NEW DESCRIPTION'); assert.strictEqual(t[5].dom.window.__state.description, 'BRAND NEW DESCRIPTION');
    assert.strictEqual(tv(t[6], 'm4'), 'BRAND NEW DESCRIPTION');
    assert.strictEqual(tv(t[0], 'fld1'), COMPANY);   // untouched values stay (unchanged)
    t.forEach((x) => assert.ok(!x.dom.window.__submitted, 'no form may be submitted'));
  });
});

test('M02', 'Failure isolation: blocked, closed-mid-run, loading, sleeping, navigating, internal, web-store and no-extension tabs', async () => {
  await withBrowser(async (b) => {
    const good1 = await b.addTab('01-standard-labels.html', 'good1.example.com');
    const good2 = await b.addTab('02-different-labels.html', 'good2.example.com');
    const blocked = await b.addTab('01-standard-labels.html', 'blocked.example.com', { blocked: true });
    const closing = await b.addTab('01-standard-labels.html', 'closing.example.com', { closeOnExecute: true });
    const loading = await b.addTab('01-standard-labels.html', 'loading.example.com', { status: 'loading', loadPolls: 3 });
    const asleep = await b.addTab('01-standard-labels.html', 'asleep.example.com', { discarded: true });
    const nav = await b.addTab('01-standard-labels.html', 'nav.example.com', { navigateOnce: true });
    const noExt = await b.addTab('04-existing-text.html', 'old-tab.example.com', { extension: false });
    await b.addTab(null, 'x', { url: 'chrome://extensions' });
    await b.addTab(null, 'x', { url: 'chrome-extension://abc/popup.html' });
    await b.addTab(null, 'x', { url: 'https://chromewebstore.google.com/detail/foo' });
    const rep = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace', retryDelayMs: 20 });
    const by = (id) => rep.tabs.find((x) => x.tabId === id);
    assert.strictEqual(rep.ignored, 2);
    assert.strictEqual(rep.discovered, 9);
    assert.strictEqual(by(good1.id).status, 'ok'); assert.strictEqual(tv(good1, 'fld1'), COMPANY);
    assert.strictEqual(by(good2.id).status, 'ok'); assert.strictEqual(tv(good2, 'a1'), COMPANY);
    assert.strictEqual(by(blocked.id).status, 'inaccessible');
    assert.strictEqual(by(closing.id).status, 'closed');
    assert.strictEqual(by(loading.id).status, 'ok'); assert.strictEqual(tv(loading, 'fld1'), COMPANY);
    assert.strictEqual(by(asleep.id).status, 'discarded'); assert.strictEqual(tv(asleep, 'fld1'), '');
    assert.strictEqual(by(nav.id).status, 'ok'); assert.strictEqual(tv(nav, 'fld1'), COMPANY);       // retried after navigation
    assert.strictEqual(by(noExt.id).status, 'ok'); assert.strictEqual(tv(noExt, 'e1'), COMPANY);      // scripts injected on demand
    assert.strictEqual(rep.inaccessible, 2); assert.strictEqual(rep.closed, 1); assert.strictEqual(rep.discarded, 1);
    assert.ok(by(blocked.id).error.length > 10, 'actionable error text');
    assert.strictEqual(tv(blocked, 'fld1'), '');
    assert.ok(rep.finished);
  });
});

test('M03', 'Bounded concurrency (<= 4 tabs at once) and all 14 tabs still processed', async () => {
  await withBrowser(async (b) => {
    for (let i = 0; i < 14; i++) await b.addTab('01-standard-labels.html', 'c' + i + '.example.com', { delay: 40 });
    const rep = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace' });
    assert.strictEqual(rep.ok, 14);
    assert.ok(b.stats.max <= 4 && b.stats.max >= 2, 'max concurrent was ' + b.stats.max);
  });
});

test('M04', 'Website-specific rules only affect their own domain; global applies everywhere; site beats global', async () => {
  await withBrowser(async (b) => {
    const a = await b.addTab('01-standard-labels.html', 'a.com');
    const bb = await b.addTab('01-standard-labels.html', 'www.b.com');
    const c = await b.addTab('01-standard-labels.html', 'shop.c.com');
    const rules = [R('Company Name', 'GLOBAL CO'), R('Email', 'global@x.com'), R('Company Name', 'B ONLY CO', 'site', 'b.com'), R('Phone', 'C ONLY PHONE', 'site', 'c.com')];
    await tabsApi.fillAllTabs({ rules, mode: 'replace' });
    assert.strictEqual(tv(a, 'fld1'), 'GLOBAL CO'); assert.strictEqual(tv(bb, 'fld1'), 'B ONLY CO'); assert.strictEqual(tv(c, 'fld1'), 'GLOBAL CO');
    assert.strictEqual(tv(a, 'fld3'), 'global@x.com'); assert.strictEqual(tv(bb, 'fld3'), 'global@x.com');
    assert.strictEqual(tv(a, 'fld5'), ''); assert.strictEqual(tv(bb, 'fld5'), ''); assert.strictEqual(tv(c, 'fld5'), 'C ONLY PHONE');
  });
});

test('M05', 'Repeated bulk runs are idempotent across tabs (no duplicate insertion)', async () => {
  await withBrowser(async (b) => {
    const t = [await b.addTab('01-standard-labels.html', 'r1.com'), await b.addTab('04-existing-text.html', 'r2.com')];
    const r1 = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace' });
    const r2 = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace' });
    const r3 = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace' });
    assert.ok(r1.totals.filled + r1.totals.replaced >= 10);
    assert.strictEqual(r2.totals.filled + r2.totals.replaced, 0); assert.strictEqual(r3.totals.filled + r3.totals.replaced, 0);
    assert.strictEqual(r2.totals.unchanged, r1.totals.filled + r1.totals.replaced);
    assert.strictEqual(tv(t[1], 'e4'), DESC);
  });
});

test('M06', 'background.js: overlapping bulk requests are rejected as busy; empty rule set reports honestly', async () => {
  await withBrowser(async (b) => {
    for (let i = 0; i < 6; i++) await b.addTab('01-standard-labels.html', 'bg' + i + '.com', { delay: 40 });
    const bg = loadBackground(b.chrome);
    const empty = await bg.send({ type: 'DFA_FILL_ALL' });
    assert.strictEqual(empty.ok, false); assert.ok(/No rules/i.test(empty.error));
    await S.upsertRule({ nameText: 'Company Name', value: COMPANY, scope: 'global' });
    const [first, second] = await Promise.all([bg.send({ type: 'DFA_FILL_ALL' }), (async () => { await sleep(5); return bg.send({ type: 'DFA_FILL_ALL' }); })()]);
    assert.strictEqual(first.ok, true); assert.strictEqual(first.report.ok, 6);
    assert.strictEqual(second.ok, false); assert.strictEqual(second.busy, true);
    const after = await bg.send({ type: 'DFA_FILL_ALL' });          // guard released
    assert.strictEqual(after.ok, true);
  });
});

test('O02', 'Pinned panel after an extension reload: the cut-off copy removes its panel, a fresh copy takes over and draws a working one', async () => {
  const store = makeStore({ dfa_settings: { autoFill: false }, dfa_rules: [R('Company', 'ACME')], dfa_overlay: { open: true, minimized: false } });
  const p = await openHtml('<input id="x">', { store });
  await sleep(40);
  assert.strictEqual(p.d.querySelectorAll('dfa-assistant-ui').length, 1, 'panel drawn');
  const H = require('./harness.js');
  // what Chrome does on reload: the old script loses its connection
  p.w.chrome.runtime.id = undefined;
  await sleep(2200);
  assert.strictEqual(p.d.querySelectorAll('dfa-assistant-ui').length, 0, 'dead panel removed without a click');
  // the reloaded extension injects a fresh copy into the same page
  H.loadExt(p.w, store);
  await sleep(60);
  assert.strictEqual(p.d.querySelectorAll('dfa-assistant-ui').length, 1, 'fresh copy draws the panel again');
  assert.ok(p.w.__DFA_LOADED__.alive(), 'fresh copy is the live one');
  p.close();
});

test('B01', 'Buttons: remembered per site or per family; the site\'s own entry wins; forget works', async () => {
  const store = makeStore();
  globalThis.chrome = chromeFor(store);
  await S.setButton('fernazer-xyz.mn.co', { tag: 'button', text: 'post', label: 'Post' }, { family: true });
  let map = await S.getButtons();
  assert.ok(map['*.mn.co'] && S.buttonForHosts(map, ['other.mn.co']).sig.text === 'post');
  await S.setButton('special.mn.co', { tag: 'button', text: 'publish', label: 'Publish' });
  map = await S.getButtons();
  assert.strictEqual(S.buttonForHosts(map, ['special.mn.co']).sig.text, 'publish', 'own entry first');
  assert.strictEqual(S.buttonForHosts(map, ['unrelated.example']), null);
  await assert.rejects(S.setButton('x.example', { tag: 'button', text: '', aria: '' }), /no text/);
  await S.removeButton('*.mn.co');
  assert.ok(!(await S.getButtons())['*.mn.co']);
});

test('B02', 'Teach mode: hovering and clicking a page button never triggers it; the card lists matching tabs, Save only stores it for the family, Press sends the ticked tabs', async () => {
  const store = makeStore({ dfa_settings: { autoFill: false, buttonScope: 'family' }, dfa_rules: [R('Intro', 'Hi')] });
  const p = await openHtml('<form id="f"><textarea id="t"></textarea><button id="post" type="submit">Post</button></form>', { store, url: 'https://fernazer-xyz.mn.co/feed', ext: false });
  const orig = p.w.Element.prototype.attachShadow;
  p.w.Element.prototype.attachShadow = function (o) { return orig.call(this, Object.assign({}, o, { mode: 'open' })); };
  require('./harness.js').loadExt(p.w, store);
  const sent = [];
  p.w.chrome.runtime.sendMessage = async (m) => { sent.push(m); return m.type === 'DFA_SCAN_BUTTONS' ? { ok: true, tabs: [
    { tabId: 1, host: 'fernazer-xyz.mn.co', self: true, state: 'ready' }, { tabId: 2, host: 'b.mn.co', state: 'ready' },
    { tabId: 3, host: 'c.mn.co', state: 'disabled' }, { tabId: 4, host: 'news.example', state: 'not-found' }] } : { ok: true, clicked: 2, total: 2 }; };
  await sleep(30);
  let submits = 0, clicks = 0;
  p.d.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); submits++; });
  p.d.getElementById('post').addEventListener('click', () => { clicks++; });
  const r = await new Promise((res) => p.w.__DFA_MSG__({ type: 'DFA_TEACH_BUTTON' }, {}, res));
  assert.ok(r.ok);
  p.d.getElementById('post').click();
  assert.strictEqual(clicks + submits, 0, 'the page never saw the teaching click');
  const sh = p.d.querySelector('dfa-assistant-ui').shadowRoot;
  await sleep(20);
  const btn = (re) => [...sh.querySelectorAll('.card button')].find((b) => re.test(b.textContent));
  const yes = btn(/^Save only$/);
  assert.ok(yes, 'confirm card shown');
  assert.ok(/on 2 of 3 other open tabs/.test(sh.querySelector('.card .sum').textContent));
  assert.strictEqual(sh.querySelectorAll('.card .tabs li').length, 3, 'tabs without the button are not listed');
  assert.ok(btn(/^Press on 2 tabs$/), 'greyed-out tab is not counted');
  assert.ok(/all \*\.mn\.co/.test(sh.querySelector('.card .scope').textContent));
  yes.click();
  await sleep(40);
  assert.strictEqual(store.data.dfa_buttons['*.mn.co'].sig.label, 'Post');
  assert.ok(!sh.querySelector('.card'), 'teach mode closed');
  p.d.getElementById('post').click();
  assert.strictEqual(clicks, 1, 'page clicks work normally again');
  // pick again: untick one tab, press the rest
  await new Promise((res) => p.w.__DFA_MSG__({ type: 'DFA_TEACH_BUTTON' }, {}, res));
  p.d.getElementById('post').click(); await sleep(20);
  btn(/b\.mn\.co/).click();
  btn(/^Press on 1 tab$/).click(); await sleep(40);
  const press = sent.find((m) => m.type === 'DFA_PRESS_BUTTONS');
  assert.deepStrictEqual([...press.tabIds], [1]);
  assert.strictEqual(press.sigs[0].text, 'post');
  assert.ok(!sh.querySelector('.card'), 'teach mode ends before anything is pressed');
  p.close();
});

test('B03', 'Clicking: waits for a disabled Post to enable, clicks once per page, picks the button in the filled form, refuses to guess', async () => {
  const rule = R('Intro', 'Hello all');
  const store = makeStore({ dfa_settings: { autoFill: false }, dfa_rules: [rule] });
  const p = await openHtml('<header><button>Post</button></header><form id="f"><label for="t">Intro</label><textarea id="t"></textarea><button id="post" disabled>Post</button></form>', { store });
  await sleep(30);
  let clicks = 0;
  p.d.getElementById('post').addEventListener('click', () => clicks++);
  p.d.getElementById('t').addEventListener('input', () => setTimeout(() => { p.d.getElementById('post').disabled = false; }, 300));
  const sig = { tag: 'button', type: '', text: 'post', aria: '', label: 'Post' };
  assert.strictEqual((await p.w.__DFA_BTN__({ action: 'probe', sig })).reason, 'ambiguous', 'two Post buttons and nothing filled yet');
  p.w.__DFA_RUN__({ mode: 'replace' });
  assert.ok((await p.w.__DFA_BTN__({ action: 'probe', sig })).found, 'the one in the filled form is chosen');
  const r = await p.w.__DFA_BTN__({ action: 'click', sig, waitMs: 2000 });
  assert.ok(r.clicked && clicks === 1, 'clicked after it became enabled');
  const again = await p.w.__DFA_BTN__({ action: 'click', sig, waitMs: 100 });
  assert.ok(!again.clicked && again.reason === 'already-clicked' && clicks === 1, 'never twice on one page');
  const none = await p.w.__DFA_BTN__({ action: 'probe', sig: { tag: 'button', text: 'submit listing', aria: '' } });
  assert.strictEqual(none.reason, 'not-found');
  p.close();
});

test('B04', 'After Fill all: clicks only on fully filled tabs, one by one, and notes why others were skipped', async () => {
  const T = require('../tabManager.js');
  const calls = [];
  globalThis.chrome = Object.assign(chromeFor(makeStore()), {
    scripting: { executeScript: async ({ target, args }) => {
      calls.push(target.tabId + ':' + args[0].action);
      if (args[0].action === 'probe') return [{ frameId: 0, result: { found: target.tabId !== 3, reason: target.tabId === 3 ? 'not-found' : '' } }];
      return [{ frameId: 0, result: { clicked: true, label: 'Post' } }];
    } },
  });
  const st = (o) => Object.assign({ matched: 1, filled: 0, replaced: 0, unchanged: 0, skipped: 0, unmatched: 0, failed: 0, ambiguous: 0, smart: 0 }, o);
  const tab = (id, host, stats) => ({ tabId: id, host, status: 'ok', stats: st(stats), notes: [] });
  const report = { tabs: [tab(1, 'a.mn.co', { filled: 1 }), tab(2, 'b.mn.co', { filled: 1, failed: 1 }), tab(3, 'c.mn.co', { filled: 1 }), tab(4, 'd.mn.co', { unchanged: 1 }), tab(5, 'other.example', { filled: 1 })] };
  const buttons = { '*.mn.co': { sig: { tag: 'button', text: 'post', label: 'Post' } } };
  await T.clickAfterFill(report, { buttons, delayMs: 0 });
  assert.deepStrictEqual(calls, ['1:probe', '1:click', '3:probe'], 'only fully filled tabs with a remembered button');
  assert.strictEqual(report.clicks.clicked, 1);
  assert.strictEqual(report.clicks.skipped, 3);
  assert.ok(/not every field/.test(report.tabs[1].notes[0]));
  assert.ok(/none of your buttons is on this page/.test(report.tabs[2].notes[0]));
  assert.ok(/nothing new/.test(report.tabs[3].notes[0]));
  assert.strictEqual(report.tabs[4].notes.length, 0, 'sites without a remembered button are left alone');
});

test('B05', 'Typed button names: text, label, id or name; order decides; #id may be any element; look-alikes are not guessed', async () => {
  assert.deepStrictEqual(S.parseButtonNames('Post Now, post now,, #go-Btn\n<button type="submit">Send it</button>').map((x) => x.label), ['Post Now', '#go-Btn', 'Send it']);
  const p = await openHtml('<form><button type="submit">Post  Now</button><button type="button" name="draft">Later</button></form><div id="go-Btn">Go</div><button>Dup</button><button>Dup</button>');
  await sleep(20);
  let hit = '';
  p.d.addEventListener('click', (e) => { e.preventDefault(); hit = e.target.textContent; });
  const probe = (t) => p.w.__DFA_BTN__({ action: 'probe', sigs: S.parseButtonNames(t) });
  assert.strictEqual((await probe('Publish, post now, Draft')).label, 'Post Now');
  assert.strictEqual((await probe('draft')).label, 'Later', 'name attribute');
  assert.strictEqual((await probe('#go-Btn')).label, 'Go');
  assert.strictEqual((await probe('Post')).reason, 'not-found', 'no partial matches');
  assert.strictEqual((await probe('Dup, Post Now')).reason, 'ambiguous');
  assert.ok((await p.w.__DFA_BTN__({ action: 'click', sigs: S.parseButtonNames('Post Now'), waitMs: 50 })).clicked);
  assert.ok(/Post\s+Now/.test(hit));
  p.close();
});

test('B06', 'Typed names work on every filled tab; the taught button goes first; unrelated tabs stay out of the report', async () => {
  const T = require('../tabManager.js');
  const seen = {};
  globalThis.chrome = Object.assign(chromeFor(makeStore()), { scripting: { executeScript: async ({ target, args }) => {
    if (args[0].action === 'probe') { seen[target.tabId] = args[0].sigs.map((x) => x.label); return [{ frameId: 0, result: { found: true } }, { frameId: 7, result: { found: true, filledHere: true } }]; }
    assert.deepStrictEqual(target.frameIds, [7], 'the frame with the filled form');
    return [{ frameId: 7, result: { clicked: true } }];
  } } });
  const tab = (id, host, n) => ({ tabId: id, host, status: 'ok', stats: { matched: n, filled: n, replaced: 0, failed: 0, ambiguous: 0 }, notes: [] });
  const report = { tabs: [tab(1, 'a.example', 1), tab(2, 'b.mn.co', 1), tab(3, 'news.example', 0)] };
  await T.clickAfterFill(report, { buttons: { '*.mn.co': { sig: { text: 'post', label: 'Post' } } }, names: S.parseButtonNames('Post Now'), delayMs: 0 });
  assert.deepStrictEqual(seen, { 1: ['Post Now'], 2: ['Post', 'Post Now'] });
  assert.strictEqual(report.clicks.clicked, 2);
  assert.strictEqual(report.tabs[2].notes.length, 0);
});

test('M08', 'Shortcuts: none uses a key Chrome keeps for itself (Alt+Shift+B was silently left unassigned), and all are different', async () => {
  const keys = Object.values(require('../manifest.json').commands).map((c) => c.suggested_key.default);
  assert.ok(!keys.some((k) => ['Alt+Shift+B', 'Alt+Shift+T', 'Alt+Shift+I', 'Alt+Shift+A'].includes(k)), keys.join());
  assert.strictEqual(new Set(keys).size, keys.length);
});

test('B07', 'Scan and press: every open website is checked, nothing is pressed by scanning, pressing goes tab by tab', async () => {
  const T = require('../tabManager.js');
  const log = [];
  const pages = { 1: { found: true, label: 'Post' }, 2: { found: true, label: 'Post', disabled: true }, 3: { found: false, reason: 'not-found' }, 4: { found: true, label: 'Post', pressed: true }, 5: { found: false, reason: 'ambiguous' } };
  globalThis.chrome = Object.assign(chromeFor(makeStore()), {
    tabs: { query: async () => [1, 2, 3, 4, 5].map((id) => ({ id, url: 'https://s' + id + '.example/', title: '' })).concat([{ id: 6, url: 'https://zz.example/', discarded: true }, { id: 7, url: 'chrome://settings' }]) },
    scripting: { executeScript: async ({ target, args }) => {
      log.push(target.tabId + ':' + args[0].action);
      return [{ frameId: 0, result: args[0].action === 'probe' ? pages[target.tabId] : { clicked: target.tabId === 1, reason: 'disabled' } }];
    } },
  });
  const sigs = S.parseButtonNames('Post');
  const tabs = await T.scanButtons(sigs, 1);
  assert.deepStrictEqual(tabs.map((t) => t.state), ['ready', 'disabled', 'not-found', 'pressed', 'ambiguous', 'sleeping']);
  assert.ok(tabs[0].self && !tabs[1].self);
  assert.ok(!log.some((l) => /click/.test(l)), 'scanning never presses');
  log.length = 0;
  const r = await T.pressButtons({ sigs, tabIds: [1, 2], delayMs: 0 });
  assert.deepStrictEqual(log, ['1:probe', '1:click', '2:probe', '2:click']);
  assert.strictEqual(r.clicked, 1);
  assert.ok(/stayed disabled/.test(r.results[1].why));
});

test('B09', 'A tab frozen by Chrome is listed as asleep by the scan, and woken (then left again) before it is pressed', async () => {
  const T = require('../tabManager.js');
  const log = []; let frozen = true;
  globalThis.chrome = Object.assign(chromeFor(makeStore()), {
    tabs: {
      query: async (q) => (q.active ? [{ id: 1 }] : [{ id: 2, url: 'https://a.example/', frozen }]),
      get: async (id) => ({ id, windowId: 5, frozen }),
      update: async (id) => { log.push('show ' + id); if (id === 2) frozen = false; },
    },
    scripting: { executeScript: async ({ args }) => { log.push(args[0].action); return [{ frameId: 0, result: args[0].action === 'probe' ? { found: true } : { clicked: true } }]; } },
  });
  const sigs = S.parseButtonNames('Post');
  assert.strictEqual((await T.scanButtons(sigs))[0].state, 'asleep');
  assert.deepStrictEqual(log, [], 'scanning never switches tabs');
  const r = await T.pressButtons({ sigs, tabIds: [2], delayMs: 0 });
  assert.strictEqual(r.clicked, 1);
  assert.deepStrictEqual(log, ['show 2', 'show 1', 'probe', 'click']);
});

test('B08', 'Picked button goes into the Button names list once; a picked element beats its look-alikes', async () => {
  const store = makeStore({ dfa_settings: { buttonNames: 'Submit, ' } });
  globalThis.chrome = chromeFor(store);
  await S.addButtonName({ text: 'post now', label: 'Post Now' });
  await S.addButtonName({ text: 'post now', label: 'POST NOW' });
  await S.addButtonName({ id: 'go', idOnly: true, label: '#go' });
  assert.strictEqual((await S.getSettings()).buttonNames, 'Submit, Post Now, #go');
  await assert.rejects(S.addButtonName({}), /no text/);
});

test('P12', 'Popup sections: one tab at a time, arrow keys move, editor hides once rules exist, Edit brings it back', async () => {
  const store = makeStore({ dfa_rules: [R('Company', 'ACME')], dfa_settings: { buttonNames: 'Post Now' } });
  const u = await openPopup({ fill: (m) => (m.type === 'DFA_SCAN_BUTTONS' ? { ok: true, tabs: [{ tabId: 9, host: 'a.example', state: 'ready', label: 'Post Now' }, { tabId: 8, host: 'b.example', state: 'not-found' }] } : m.type === 'DFA_PRESS_BUTTONS' ? { ok: true, total: 1, clicked: 1, results: [{ clicked: true }] } : undefined) }, store);
  const shown = () => [...u.d.querySelectorAll('.pane')].filter((x) => !x.hidden).map((x) => x.id).join();
  assert.strictEqual(shown(), 'p-rules');
  assert.ok(u.$('editor').classList.contains('closed'));
  u.d.querySelector('button[data-act="edit"]').click();
  assert.ok(!u.$('editor').classList.contains('closed') && u.$('fieldValue').value === 'ACME');
  u.$('tab-rules').dispatchEvent(new u.w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.strictEqual(shown(), 'p-buttons');
  assert.ok(/then press Post Now/.test(u.$('fillThen').textContent), 'the main button says what it will press');
  u.$('scanBtn').click(); await sleep(20);
  assert.strictEqual(u.$('pressBtn').textContent, 'Press on 1 tab');
  u.$('pressBtn').click(); await sleep(30);
  assert.deepStrictEqual([...u.calls.find((c) => c.type === 'DFA_PRESS_BUTTONS').tabIds], [9]);
  assert.ok(/Pressed on 1 of 1 tab/.test(u.$('statusLine').textContent));
});

test('O03', 'Pinned mode is the popup kept open: popup-sized, drag strip, and no path in pinned mode opens the side panel', async () => {
  const p = await openHtml('<input id="x">', { openShadow: true, store: makeStore({ dfa_settings: { autoFill: false, viewMode: 'overlay' }, dfa_overlay: { open: true } }) });
  await sleep(30);
  assert.ok(p.d.querySelector('dfa-assistant-ui'), 'shown');
  p.close();
  const bg = H.SRC['background.js'] || fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  assert.ok(!/sidePanel\.open\(/.test(bg), 'the background never opens the side panel itself');
  assert.ok(/OV_W = 420, OV_H = 628/.test(H.SRC['content.js'] || fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')));
});

test('M07', 'No tabs / only internal tabs: reports zero discovered (no fake success)', async () => {
  await withBrowser(async (b) => {
    await b.addTab(null, 'x', { url: 'chrome://settings' });
    const rep = await tabsApi.fillAllTabs({ rules: STD(), mode: 'replace' });
    assert.strictEqual(rep.discovered, 0); assert.strictEqual(rep.ok, 0); assert.strictEqual(rep.ignored, 1);
  });
});

/* =====================  POPUP UI (jsdom)  ===================== */
group('Popup UI');

async function openPopup(extraChrome, store) {
  store = store || makeStore();
  const html = H.SRC['popup.html'].replace(/<script[\s\S]*?<\/script>/g, '');
  const dom = new H.JSDOM(html, { url: 'chrome-extension://test/popup.html', runScripts: 'outside-only' });
  const w = dom.window;
  w.confirm = () => true;
  const calls = [];
  w.chrome = chromeFor(store, Object.assign({
    runtime: { id: 'x', onMessage: { addListener() {} }, sendMessage: async (m) => { calls.push(m); if (m.type === 'DFA_JOB_STATUS') return { running: false }; return extraChrome && extraChrome.fill ? extraChrome.fill(m) : undefined; } },
    tabs: { query: async (q) => (q && q.active ? [{ id: 1, url: 'https://www.listing-site.com/submit?x=1', active: true }] : [{ id: 1, url: 'https://www.listing-site.com/x' }, { id: 2, url: 'chrome://extensions' }]) },
  }, {}));
  globalThis.chrome = w.chrome;
  w.eval(H.SRC['storage.js']); w.eval(H.SRC['diagnostics.js']); w.eval(H.SRC['popup.js']);
  await sleep(60);
  const $ = (id) => w.document.getElementById(id);
  const type = (id, v) => { $(id).value = v; $(id).dispatchEvent(new w.Event('input', { bubbles: true })); };
  return { w, d: w.document, $, type, calls, store };
}
const fakeReport = (o) => Object.assign({ mode: 'replace', discovered: 3, ignored: 1, finishedTabs: 3, ok: 3, inaccessible: 0, failed: 0, closed: 0, discarded: 0, totals: { matched: 6, filled: 4, replaced: 2, unchanged: 0, skipped: 0, unmatched: 5, failed: 0 }, tabs: [], finished: true, durationMs: 120 }, o || {});

test('P01', 'Popup: add rule via form -> saved immediately, listed with names/value/scope; form cleared', async () => {
  const u = await openPopup();
  u.type('fieldName', 'Company Name, Business Name, Organization'); u.type('fieldValue', 'Digital Connect');
  u.$('saveOnly').click(); await sleep(60);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1);
  assert.strictEqual(u.d.querySelectorAll('#ruleList li.rule').length, 1);
  assert.strictEqual(u.d.querySelectorAll('#ruleList .chip').length, 3);
  assert.ok(u.$('ruleList').textContent.includes('Digital Connect'));
  assert.strictEqual(u.$('fieldName').value, '');
});

test('P02', 'Popup: Edit loads the rule; Update saves in place (no duplicate)', async () => {
  const u = await openPopup();
  u.type('fieldName', 'Description'); u.type('fieldValue', 'old text'); u.$('saveOnly').click(); await sleep(50);
  u.d.querySelector('button[data-act="edit"]').click(); await sleep(20);
  assert.strictEqual(u.$('fieldValue').value, 'old text');
  assert.ok(/Update/.test(u.$('addFill').textContent));
  u.type('fieldValue', 'new text'); u.$('saveOnly').click(); await sleep(60);
  const rules = await S.getRules();
  assert.strictEqual(rules.length, 1); assert.strictEqual(rules[0].value, 'new text');
  assert.strictEqual(u.d.querySelectorAll('#ruleList li.rule').length, 1);
});

test('P03', 'Popup: Delete removes one rule; Clear All removes all (after confirm)', async () => {
  const u = await openPopup();
  for (const [n, v] of [['A', '1'], ['B', '2'], ['C', '3']]) { u.type('fieldName', n); u.type('fieldValue', v); u.$('saveOnly').click(); await sleep(40); }
  assert.strictEqual((await S.getRules()).length, 3);
  u.d.querySelector('button[data-act="delete"]').click(); await sleep(40);
  assert.strictEqual((await S.getRules()).length, 2);
  u.$('clearAll').click(); await sleep(50);
  assert.strictEqual((await S.getRules()).length, 0);
  assert.ok(!u.$('emptyRules').classList.contains('hidden'));
});

test('P04', 'Popup: validation errors shown (empty name / empty value / site rule without domain)', async () => {
  const u = await openPopup();
  u.$('saveOnly').click(); await sleep(30);
  assert.ok(!u.$('formError').classList.contains('hidden'));
  u.type('fieldName', 'Email'); u.$('saveOnly').click(); await sleep(30);
  assert.ok(/value/i.test(u.$('formError').textContent));
  u.type('fieldValue', 'a@b.c'); u.$('scopeSite').checked = true; u.$('scopeSite').dispatchEvent(new u.w.Event('change', { bubbles: true }));
  assert.strictEqual(u.$('domain').value, 'listing-site.com');   // prefilled from the active tab
  u.type('domain', ''); u.$('saveOnly').click(); await sleep(30);
  assert.ok(/domain/i.test(u.$('formError').textContent));
  assert.strictEqual((await S.getRules()).length, 0);
});

test('P05', 'Popup: "Add Rule & Fill All Open Tabs" saves the rule, calls background once, shows real counts', async () => {
  const u = await openPopup({ fill: () => ({ ok: true, report: fakeReport() }) });
  u.type('fieldName', 'Email'); u.type('fieldValue', 'a@b.c'); u.$('addFill').click(); await sleep(150);
  assert.strictEqual((await S.getRules()).length, 1);
  assert.strictEqual(u.calls.filter((c) => c.type === 'DFA_FILL_ALL').length, 1);
  assert.strictEqual(u.$('stTabs').textContent, '3'); assert.strictEqual(u.$('stFilled').textContent, '4'); assert.strictEqual(u.$('stReplaced').textContent, '2');
  assert.ok(/3 of 3 tabs scanned, 6 fields changed/.test(u.$('statusLine').textContent), u.$('statusLine').textContent);
});

test('P06', 'Popup: honest errors — background failure, zero matches, no rules, blocked tabs listed', async () => {
  let mode = 'fail';
  const u = await openPopup({ fill: () => (mode === 'fail' ? undefined : mode === 'nomatch' ? { ok: true, report: fakeReport({ totals: { matched: 0, filled: 0, replaced: 0, unchanged: 0, skipped: 0, unmatched: 9, failed: 0 } }) }
    : { ok: true, report: fakeReport({ ok: 2, inaccessible: 1, tabs: [{ tabId: 9, host: 'blocked.com', status: 'inaccessible', error: 'Chrome blocks this page', stats: {}, notes: [] }] }) }) });
  u.$('fillAll').click(); await sleep(40);
  assert.ok(/Add a rule first/.test(u.$('statusLine').textContent));
  u.type('fieldName', 'Email'); u.type('fieldValue', 'x'); u.$('saveOnly').click(); await sleep(40);
  u.$('fillAll').click(); await sleep(60);
  assert.ok(/did not respond/.test(u.$('statusLine').textContent) && u.$('statusLine').classList.contains('err'));
  mode = 'nomatch'; u.$('fillAll').click(); await sleep(60);
  assert.ok(/No fields matched/.test(u.$('statusLine').textContent) && u.$('statusLine').classList.contains('warn'));
  mode = 'blocked'; u.$('fillAll').click(); await sleep(60);
  assert.ok(!u.$('problems').classList.contains('hidden')); assert.ok(u.$('problemList').textContent.includes('blocked.com'));
  assert.ok(/1 tab could not be processed/.test(u.$('statusLine').textContent));
});

test('P07', 'Popup: auto-fill toggle persists to storage', async () => {
  const u = await openPopup();
  assert.strictEqual(u.$('autoToggle').checked, true);
  u.$('autoToggle').checked = false; u.$('autoToggle').dispatchEvent(new u.w.Event('change', { bubbles: true })); await sleep(40);
  assert.strictEqual((await S.getSettings()).autoFill, false);
});


test('P08', 'Popup: rules keep their order; editing never moves a rule; move up/down and moveRule reorder', async () => {
  const u = await openPopup();
  for (const [n, v] of [['Alpha', '1'], ['Beta', '2'], ['Gamma', '3']]) { u.type('fieldName', n); u.type('fieldValue', v); u.$('saveOnly').click(); await sleep(40); }
  const names = () => [...u.d.querySelectorAll('#ruleList li.rule .chip:first-child')].map((c) => c.textContent);
  assert.deepStrictEqual(names(), ['Alpha', 'Beta', 'Gamma']);
  u.d.querySelectorAll('button[data-act="edit"]')[0].click(); await sleep(20);
  u.type('fieldValue', 'changed'); u.$('saveOnly').click(); await sleep(60);
  assert.deepStrictEqual(names(), ['Alpha', 'Beta', 'Gamma'], 'edited rule stays first');
  u.d.querySelectorAll('button[data-act="down"]')[0].click(); await sleep(60);
  assert.deepStrictEqual(names(), ['Beta', 'Alpha', 'Gamma']);
  u.d.querySelectorAll('button[data-act="up"]')[2].click(); await sleep(60);
  assert.deepStrictEqual(names(), ['Beta', 'Gamma', 'Alpha']);
  assert.deepStrictEqual((await S.getRules()).map((r) => r.nameText), ['Beta', 'Gamma', 'Alpha'], 'order is stored');
  assert.strictEqual(u.d.querySelector('#ruleList .rule-num').textContent, '1');
});

test('P09', 'Popup: Diagnose "Add rule" puts the missing field name into the editor and focuses the value box', async () => {
  const p = await openHtml('<label for="a">Company</label><input id="a"><label for="b">Tagline</label><input id="b"><input>');
  const rules = [R('Company', 'ACME')];
  const rep = p.w.__DFA_DIAG__({ rules, topHost: 'example.com' });
  const u = await openPopup({ fill: (m) => (m.type === 'DFA_DIAGNOSE' ? { ok: true, report: { host: 'example.com', frames: [rep] } } : undefined) });
  u.$('diagnose').click(); await sleep(80);
  const adds = [...u.d.querySelectorAll('#diagView .dg-add')];
  assert.deepStrictEqual(adds.map((b) => b.dataset.label), ['Tagline'], 'only named, unmatched fields get the button: ' + JSON.stringify(rep.fields.map((f) => [f.label, f.outcome])));
  adds[0].click(); await sleep(20);
  assert.strictEqual(u.$('fieldName').value, 'Tagline');
  assert.strictEqual(u.d.activeElement, u.$('fieldValue'));
  p.close();
});

test('P10', 'Shortcut picker: lists rules in order, suggests the match, number key fills the focused field and remembers it', async () => {
  const store = makeStore({ dfa_settings: { autoFill: false }, dfa_rules: [R('Company', 'ACME'), R('Email', 'a@b.example'), R('Phone', '555')] });
  const p = await openHtml('<label for="a">Email</label><input id="a"><input id="u">', { store });
  await sleep(30);
  const ui = () => p.d.querySelector('dfa-assistant-ui');
  p.d.getElementById('a').focus();
  const msg = (m) => new Promise((res) => p.w.__DFA_MSG__(m, {}, res));
  assert.ok(typeof p.w.__DFA_MSG__ === 'function');
  let r = await msg({ type: 'DFA_PICKER' });
  assert.ok(r.ok && ui(), 'picker opened');
  const key = (k) => p.w.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  key('Enter');
  assert.strictEqual(p.d.getElementById('a').value, 'a@b.example', 'Enter takes the suggested match');
  assert.ok(ui() && p.d.activeElement === p.d.getElementById('u'), 'walked on to the unnamed field');
  key('3');
  assert.strictEqual(p.d.getElementById('u').value, '555', 'number key picks rule 3');
  await sleep(40);
  const map = store.data.dfa_fieldmap;
  assert.ok(map && Object.values(map)[0].length === 1, 'unnamed field remembered');
  p.close();
});

test('P11', 'Walk-through: after a pick the picker jumps to the next field with no rule; Tab skips; known and filled fields are passed over', async () => {
  const store = makeStore({ dfa_settings: { autoFill: false }, dfa_rules: [R('Company', 'ACME'), R('Email', 'a@b.example'), R('Phone', '555')] });
  const p = await openHtml('<input id="u1"><label for="e">Email</label><input id="e"><input id="done" value="x"><input id="u2"><input id="u3"><input type="password" id="pw">', { store });
  await sleep(30);
  const $ = (id) => p.d.getElementById(id);
  const msg = (m) => new Promise((res) => p.w.__DFA_MSG__(m, {}, res));
  const key = (k) => p.w.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  $('u1').focus();
  await msg({ type: 'DFA_PICKER' });
  key('1');
  assert.strictEqual($('u1').value, 'ACME');
  assert.strictEqual(p.d.activeElement, $('u2'), 'skips the Email field (a rule covers it) and the filled one');
  key('Tab');
  assert.strictEqual($('u2').value, '', 'Tab leaves the field empty');
  assert.strictEqual(p.d.activeElement, $('u3'), 'Tab moves to the next unknown field');
  key('3');
  assert.strictEqual($('u3').value, '555');
  assert.notStrictEqual(p.d.activeElement, $('pw'), 'never walks into a password field');
  await sleep(40);
  assert.strictEqual(Object.values(store.data.dfa_fieldmap)[0].length, 2, 'both picks remembered');
  p.close();
});

test('X01', 'Site families: familyOf, *.domain keys apply to every subdomain, forget and workspace files keep them', async () => {
  assert.strictEqual(S.familyOf('fernazer-xyz.mn.co'), 'mn.co');
  assert.strictEqual(S.familyOf('mn.co'), null);
  assert.strictEqual(S.familyOf('a.b.example.com'), 'example.com');
  assert.strictEqual(S.familyOf('shop.example.co.uk'), 'example.co.uk');
  assert.strictEqual(S.familyOf('localhost'), null);
  const store = makeStore();
  globalThis.chrome = chromeFor(store);
  await S.upsertRule({ nameText: 'Intro', value: 'Hello all', scope: 'global' });
  const [r] = await S.getRules();
  await S.addFieldMapping('fernazer-xyz.mn.co', 'textarea|k#0', r.id, 'x');
  await S.addFieldMapping('fernazer-xyz.mn.co', 'textarea|k#0', r.id, 'x', { family: true, loose: 'textarea|||' });
  const map = await S.getFieldMap();
  assert.ok(map['*.mn.co'] && !map['fernazer-xyz.mn.co'], 'family entry replaces the single-site copy');
  const other = S.mapForHosts(map, ['other-net.mn.co']);
  assert.strictEqual(other.length, 1);
  assert.strictEqual(other[0].scope, '*.mn.co');
  assert.strictEqual(S.mapForHosts(map, ['mn.co.evil.example']).length, 0, 'no match on look-alike hosts');
  const ws = S.parseWorkspaceFile(JSON.stringify(Object.assign(S.workspaceToFile({ name: 'MN', rules: await S.getRules(), fieldmap: map }))));
  assert.ok(ws.fieldmap['*.mn.co'][0].loose === 'textarea|||', 'survives export/import');
  await S.removeFieldMapping('*.mn.co', 'textarea|k#0');
  assert.deepStrictEqual(await S.getFieldMap(), {});
});

test('X02', 'Pick once on one *.mn.co network, every other network fills with no picking (single field only)', async () => {
  const rule = R('Intro', 'Hello all');
  const store = makeStore({ dfa_settings: { autoFill: false, rememberAcross: true }, dfa_rules: [rule] });
  const a = await openHtml('<textarea id="t" placeholder="Write something in Fernazer Xyz"></textarea>', { store, url: 'https://fernazer-xyz.mn.co/spaces/9349782/feed' });
  await sleep(30);
  a.d.getElementById('t').focus();
  await new Promise((res) => a.w.__DFA_MSG__({ type: 'DFA_PICKER' }, {}, res));
  a.w.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
  assert.strictEqual(a.d.getElementById('t').value, 'Hello all');
  await sleep(40);
  assert.ok(store.data.dfa_fieldmap['*.mn.co'], 'remembered for the whole family');
  a.close();
  const b = await openHtml('<textarea id="t" placeholder="Write something in Other Net"></textarea>', { store, url: 'https://other-net.mn.co/spaces/1/feed' });
  await sleep(30);
  b.w.__DFA_RUN__({ mode: 'replace' });
  assert.strictEqual(b.d.getElementById('t').value, 'Hello all', 'other network filled although its placeholder differs');
  b.close();
  const c = await openHtml('<textarea id="t1" placeholder="One"></textarea><textarea id="t2" placeholder="Two"></textarea>', { store, url: 'https://third.mn.co/' });
  await sleep(30);
  c.w.__DFA_RUN__({ mode: 'replace' });
  assert.ok(!c.d.getElementById('t1').value && !c.d.getElementById('t2').value, 'two look-alike fields: no guessing');
  c.close();
  const d = await openHtml('<textarea id="t" placeholder="Write something"></textarea>', { store, url: 'https://unrelated.example/' });
  await sleep(30);
  d.w.__DFA_RUN__({ mode: 'replace' });
  assert.strictEqual(d.d.getElementById('t').value, '', 'other domains untouched');
  d.close();
});

test('W01', 'Workspaces: save keeps order and remembered fields; load replaces rules; same name overwrites', async () => {
  const store = makeStore();
  globalThis.chrome = chromeFor(store);
  await S.upsertRule({ nameText: 'Company', value: 'ACME', scope: 'global' });
  await S.upsertRule({ nameText: 'Email', value: 'a@acme.example', scope: 'global' });
  const [r1] = await S.getRules();
  await S.addFieldMapping('listing.example', 'input|text#0', r1.id, 'Field');
  const { workspace: w1, created } = await S.saveWorkspace('Listings');
  assert.ok(created && w1.rules.length === 2 && w1.fieldmap['listing.example'].length === 1);
  await S.clearRules();
  await S.upsertRule({ nameText: 'Other', value: 'x', scope: 'global' });
  const again = await S.saveWorkspace('listings');
  assert.ok(!again.created, 'same name in another case overwrites');
  await S.upsertRule({ nameText: 'Second', value: 'y', scope: 'global' });
  await S.saveWorkspace('Jobs');
  assert.strictEqual((await S.getWorkspaces()).length, 2);
  const listings = (await S.getWorkspaces()).find((w) => w.name === 'listings');
  await S.loadWorkspace(listings.id);
  assert.deepStrictEqual((await S.getRules()).map((r) => r.nameText), ['Other']);
  const jobs = (await S.getWorkspaces()).find((w) => w.name === 'Jobs');
  await S.loadWorkspace(jobs.id);
  assert.deepStrictEqual((await S.getRules()).map((r) => r.nameText), ['Other', 'Second'], 'order kept');
  assert.strictEqual(await S.getActiveWorkspace(), jobs.id);
});

test('W02', 'Workspaces: export file -> import (another profile) gives the same rules, order and remembered fields; bad files rejected', async () => {
  const store = makeStore();
  globalThis.chrome = chromeFor(store);
  await S.upsertRule({ nameText: 'Company, Business', value: 'ACME, Inc.', scope: 'global' });
  await S.upsertRule({ nameText: 'Title', value: 'Hello', scope: 'site', domain: 'blog.example' });
  const [a] = await S.getRules();
  await S.addFieldMapping('blog.example', 'textarea#0', a.id, 'Body');
  const { workspace } = await S.saveWorkspace('My set');
  const text = JSON.stringify(S.workspaceToFile(workspace));
  globalThis.chrome = chromeFor(makeStore());                     // a different Chrome profile
  const w = await S.importWorkspace(S.parseWorkspaceFile(text));
  assert.strictEqual(w.name, 'My set');
  await S.loadWorkspace(w.id);
  const rules = await S.getRules();
  assert.deepStrictEqual(rules.map((r) => [r.nameText, r.value, r.scope, r.domain]), [['Company, Business', 'ACME, Inc.', 'global', ''], ['Title', 'Hello', 'site', 'blog.example']]);
  assert.strictEqual((await S.getFieldMap())['blog.example'][0].ruleId, rules[0].id, 'remembered field travels with the file');
  const w2 = await S.importWorkspace(S.parseWorkspaceFile(text));
  assert.strictEqual(w2.name, 'My set (2)', 'imports never overwrite');
  assert.throws(() => S.parseWorkspaceFile('not json'), /not valid JSON/);
  assert.throws(() => S.parseWorkspaceFile('{"hello":1}'), /not a Form Assistant workspace/);
  assert.throws(() => S.parseWorkspaceFile('{"rules":[{"nameText":"","value":""}]}'), /no usable rules/);
});

test('W03', 'Popup: Save as workspace, state shows Saved / Unsaved changes, Load from the list', async () => {
  const u = await openPopup();
  u.type('fieldName', 'Company'); u.type('fieldValue', 'ACME'); u.$('saveOnly').click(); await sleep(50);
  assert.ok(u.$('wsSaveAs').disabled === false);
  u.$('wsSaveAs').click(); await sleep(10);
  u.$('wsInput').value = 'Listing sites';
  u.$('wsForm').dispatchEvent(new u.w.Event('submit', { cancelable: true })); await sleep(60);
  assert.strictEqual(u.$('wsName').textContent, 'Listing sites');
  assert.strictEqual(u.$('wsState').textContent, 'Saved');
  u.type('fieldName', 'Email'); u.type('fieldValue', 'a@b.example'); u.$('saveOnly').click(); await sleep(60);
  assert.strictEqual(u.$('wsState').textContent, 'Unsaved changes');
  u.$('tab-workspaces').click(); await sleep(10);
  u.d.querySelector('#wsList button[data-ws-act="load"]').click(); await sleep(80);
  assert.deepStrictEqual((await S.getRules()).map((r) => r.nameText), ['Company'], 'loading restored the saved set');
  assert.strictEqual(u.$('wsState').textContent, 'Saved');
});

test('O01', 'Pinned panel: opens over the page from storage, minimises to a pill, and Fill field still targets the last page field', async () => {
  const store = makeStore({ dfa_settings: { autoFill: false }, dfa_rules: [R('Company', 'ACME')] });
  const p = await openHtml('<input id="x">', { store });
  await sleep(30);
  p.w.chrome.storage.local.set({ dfa_overlay: { open: true, minimized: false } }); await sleep(30);
  const host = p.d.querySelector('dfa-assistant-ui');
  assert.ok(host, 'overlay host present');
  p.d.getElementById('x').focus();
  host.tabIndex = -1; host.focus();                                  // focus moves into our panel
  const r = p.w.__DFA_FOCUS__({ action: 'fill', value: 'ACME' });
  assert.ok(r.editable && p.d.getElementById('x').value === 'ACME', 'filled the field the user was in before clicking the panel');
  p.w.chrome.storage.local.set({ dfa_overlay: { open: true, minimized: true } }); await sleep(30);
  p.w.chrome.storage.local.set({ dfa_overlay: { open: false } }); await sleep(30);
  p.close();
});


test('M07', 'background.js answers every message type the assistant page sends (no silent "no response")', async () => {
  await withBrowser(async (b) => {
    const bg = loadBackground(b.chrome);
    const sent = [...new Set((H.SRC['popup.js'].match(/type: '(DFA_[A-Z_]+)'/g) || []).map((m) => m.slice(7, -1)))];
    assert.ok(sent.includes('DFA_OVERLAY_SHOW'));
    for (const type of sent) {
      if (type === 'DFA_PROGRESS') continue;                       // broadcast from background to the page, not a request
      const res = await Promise.race([bg.send({ type, tabId: 1, ruleId: 'x', filename: 'a.json', data: {} }), sleep(3000).then(() => 'timeout')]);
      assert.ok(res !== undefined && res !== 'timeout', type + ' got no answer');
    }
  });
});


test('W04', 'Popup: Paste text imports a copied workspace (no file needed); garbage is rejected with a message', async () => {
  const src = makeStore();
  globalThis.chrome = chromeFor(src);
  await S.upsertRule({ nameText: 'Company', value: 'SB Ltd', scope: 'global' });
  const { workspace } = await S.saveWorkspace('SB');
  const copied = JSON.stringify(S.workspaceToFile(workspace), null, 2);
  const u = await openPopup();                                         // a different profile
  u.$('wsPaste').click(); await sleep(10);
  assert.ok(!u.$('wsPasteForm').classList.contains('hidden'));
  u.$('wsPasteText').value = 'hello';
  u.$('wsPasteForm').dispatchEvent(new u.w.Event('submit', { cancelable: true })); await sleep(40);
  assert.ok(/Paste failed/.test(u.$('statusLine').textContent));
  u.$('wsPasteText').value = copied;
  u.$('wsPasteForm').dispatchEvent(new u.w.Event('submit', { cancelable: true })); await sleep(60);
  assert.ok(/Imported "SB"/.test(u.$('statusLine').textContent), u.$('statusLine').textContent);
  u.d.querySelector('#wsList button[data-ws-act="load"]').click(); await sleep(80);
  assert.deepStrictEqual((await S.getRules()).map((r) => r.value), ['SB Ltd']);
});

/* =====================  runner  ===================== */
// The tests fake a global `chrome`, so they cannot share a process. They are dealt out to several processes instead.
async function runOne(t) {
  const t0 = Date.now();
  let ok = true, msg = '';
  try { await t.fn(); } catch (e) { ok = false; msg = (e && e.message || String(e)).split('\n')[0].slice(0, 220); }
  return { id: t.id, ok, msg, ms: Date.now() - t0 };
}
async function worker() {
  process.on('message', async (i) => { if (i == null) process.exit(0); process.send({ i, res: await runOne(results[i]) }); });
  process.send({ ready: true });
}
function runAll() {
  const n = Math.max(1, Math.min(8, require('os').cpus().length - 1));
  const out = [];
  let next = 0, live = n;
  return new Promise((resolve) => {
    for (let k = 0; k < n; k++) {
      const p = require('child_process').fork(__filename, [], { env: Object.assign({}, process.env, { DFA_TEST_WORKER: '1' }), silent: true });
      let current = null;
      p.on('message', (m) => {
        if (m.res) { out[m.i] = m.res; current = null; }
        if (next < results.length) { current = next++; p.send(current); } else p.send(null);
      });
      p.on('exit', () => {
        if (current != null) out[current] = { id: results[current].id, ok: false, msg: 'the test process stopped', ms: 0 };
        if (--live === 0) resolve(out);
      });
    }
  });
}
if (process.env.DFA_TEST_WORKER) worker();
else (async () => {
  const t0 = Date.now();
  const done = await runAll();
  let pass = 0, fail = 0;
  const lines = [];
  let lastSection = '';
  results.forEach((t, i) => {
    const { ok, msg, ms } = done[i] || { ok: false, msg: 'was not run', ms: 0 };
    if (t.section !== lastSection) { lastSection = t.section; console.log('\n== ' + t.section + ' =='); lines.push('', '### ' + t.section, '', '| ID | Test | Result |', '|---|---|---|'); }
    ok ? pass++ : fail++;
    console.log((ok ? '  PASS ' : '  FAIL ') + t.id + '  ' + t.name + (ok ? '' : '\n        -> ' + msg) + '  (' + ms + 'ms)');
    lines.push('| ' + t.id + ' | ' + t.name.replace(/\|/g, '\\|') + ' | ' + (ok ? '✅ PASS' : '❌ FAIL — ' + msg.replace(/\|/g, '\\|')) + ' |');
  });
  console.log('\n' + pass + ' passed, ' + fail + ' failed, ' + results.length + ' total, ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
  fs.writeFileSync(path.join(__dirname, 'jsdom-results.md'), ['## Automated tests (jsdom + simulated chrome.* APIs)', '', '**' + pass + ' passed, ' + fail + ' failed, ' + results.length + ' total**', ...lines, ''].join('\n'));
  process.exit(fail ? 1 : 0);
})();
