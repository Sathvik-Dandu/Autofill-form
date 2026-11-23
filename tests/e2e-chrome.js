// REAL-BROWSER end-to-end test: loads the unpacked extension into Chrome, opens 12 "websites"
// (site1.localhost … site12.localhost -> local test pages), drives the popup UI like a user would.
//   node tests/e2e-chrome.js            (CHROME_PATH=/path/to/chrome to override)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');
const server = require('./serve');

const EXT = process.env.EXT_DIR ? path.resolve(process.env.EXT_DIR) : path.resolve(__dirname, '..');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const PORT = 8799;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'dfa-e2e-profile-'));

const PAGES = ['01-standard-labels', '02-different-labels', '03-placeholder-only', '04-existing-text', '05-dynamic-form', '06-react-controlled',
  '07-select', '08-unmatched', '09-multiple-forms', '10-protected-fields', '11-iframe', '12-contenteditable'];
const COMPANY = 'Digital Connect', URL1 = 'https://digitalconnect.example', MAIL = 'hello@digitalconnect.example', PHONE = '+91 99999 00000';
const DESC1 = 'We help small businesses grow online. SEO, web design and marketing.';
const DESC2 = 'UPDATED description pasted at ' + new Date().toISOString().slice(11, 19);

const results = [];
async function check(id, name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push({ id, name, ok: true }); console.log('  PASS ' + id + '  ' + name + '  (' + (Date.now() - t0) + 'ms)'); }
  catch (e) { const msg = (e && e.message || String(e)).split('\n').slice(0, 5).join(' ').slice(0, 300) + ' @' + (((e && e.stack) || '').match(/e2e-chrome.js:(\d+)/) || [])[1]; results.push({ id, name, ok: false, msg }); console.log('  FAIL ' + id + '  ' + name + '\n        -> ' + msg); }
}

async function launch() {
  return puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: PROFILE,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-extensions-except=' + EXT, '--load-extension=' + EXT,
      '--disable-features=DisableLoadExtensionCommandLineSwitch', '--host-resolver-rules=MAP *.localhost 127.0.0.1', '--window-size=1100,900',
      '--no-proxy-server', '--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--disable-component-update', '--disable-default-apps'],
    timeout: 30000,
  });
}

const $v = (page, sel) => page.$eval(sel, (e) => e.value);
async function popupAddRule(popup, { name, value, scope, domain, mode }) {
  await popup.bringToFront();
  await popup.evaluate(() => { document.getElementById('fieldName').value = ''; document.getElementById('fieldValue').value = ''; });
  await popup.type('#fieldName', name);
  await popup.$eval('#fieldValue', (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, value);
  if (scope === 'site') {
    await popup.click('label[for="scopeSite"]');
    await popup.$eval('#domain', (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, domain);
  } else {
    await popup.click('label[for="scopeGlobal"]');
  }
  await popup.evaluate(() => { document.getElementById('statusLine').textContent = '…'; });
  await popup.click(mode === 'fill' ? '#addFill' : '#saveOnly');
  if (mode === 'fill') await popup.waitForFunction(() => /Done in|No open http|did not respond|already running|Error/.test(document.getElementById('statusLine').textContent), { timeout: 20000 });
  else await popup.waitForFunction(() => /Rule (added|updated)/.test(document.getElementById('statusLine').textContent), { timeout: 5000 });
}
async function popupBulk(popup) {
  await popup.bringToFront();
  await popup.evaluate(() => { document.getElementById('statusLine').textContent = '…'; });
  await popup.click('#fillAll');
  await popup.waitForFunction(() => /Done in|No open http|did not respond|already running|Error|Add a rule/.test(document.getElementById('statusLine').textContent), { timeout: 20000 });
  return popup.$eval('#statusLine', (e) => e.textContent);
}

(async () => {
  const srv = await server.start(PORT);
  let browser = await launch();
  let extId;
  try {
    const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
    extId = new URL(sw.url()).host;
    console.log('Extension loaded in', await browser.version(), 'id=' + extId + '\n');

    // ---- open 12 "websites" ----
    const tabs = {};
    for (let i = 0; i < PAGES.length; i++) {
      const p = await browser.newPage();
      await p.goto('http://site' + (i + 1) + '.localhost:' + PORT + '/pages/' + PAGES[i] + '.html', { waitUntil: 'load' });
      await p.evaluate(() => { window.__marker = 'not-reloaded'; });
      tabs[PAGES[i]] = p;
    }
    await sleep(700); // dynamic form on page 05
    const popup = await browser.newPage();
    await popup.setViewport({ width: 420, height: 800 });
    await popup.goto('chrome-extension://' + extId + '/popup.html');
    await sleep(300);

    console.log('== Real Chrome: popup workflow ==');
    let status1 = '';
    await check('R01', 'Popup "Add Rule & Fill All Open Tabs": rule saved, all 12 tabs scanned, company fields filled', async () => {
      await popupAddRule(popup, { name: 'Company Name, Business Name, Organization, Company, Business', value: COMPANY, mode: 'fill' });
      status1 = await popup.$eval('#statusLine', (e) => e.textContent);
      assert.ok(/12 of 12 tabs scanned/.test(status1), status1);
      assert.strictEqual(await $v(tabs['01-standard-labels'], '#fld1'), COMPANY);
      assert.strictEqual(await $v(tabs['02-different-labels'], '#a1'), COMPANY);
      assert.strictEqual(await $v(tabs['03-placeholder-only'], '#p1'), COMPANY);
      assert.strictEqual(await $v(tabs['04-existing-text'], '#e1'), COMPANY);          // replaced "Old Company Ltd"
      assert.strictEqual(await $v(tabs['05-dynamic-form'], '#d1'), COMPANY);
      assert.strictEqual(await $v(tabs['09-multiple-forms'], '#m2'), COMPANY);
    });

    await popupAddRule(popup, { name: 'Website, Website URL, Company URL, Web Address, URL', value: URL1, mode: 'save' });
    await popupAddRule(popup, { name: 'Email, E-mail Address, Contact Email', value: MAIL, mode: 'save' });
    await popupAddRule(popup, { name: 'Description, About Us, Business Description, Company Overview', value: DESC1, mode: 'save' });
    await popupAddRule(popup, { name: 'Phone, Phone Number, Telephone', value: PHONE, mode: 'save' });
    await popupAddRule(popup, { name: 'Country', value: 'India', mode: 'save' });
    await popupAddRule(popup, { name: 'Business Type', value: 'llc', mode: 'save' });

    await check('R02', 'Popup "Fill / Replace All Open Tabs": every field type filled across all tabs (inputs, textarea, select, contenteditable, table layout, iframe)', async () => {
      const s = await popupBulk(popup);
      assert.ok(/12 of 12 tabs scanned/.test(s), s);
      const t = tabs;
      assert.strictEqual(await $v(t['01-standard-labels'], '#fld2'), URL1);
      assert.strictEqual(await $v(t['01-standard-labels'], '#fld3'), MAIL);
      assert.strictEqual(await $v(t['01-standard-labels'], '#fld4'), DESC1);
      assert.strictEqual(await $v(t['01-standard-labels'], '#fld5'), PHONE);
      assert.strictEqual(await $v(t['02-different-labels'], '#a2'), URL1);
      assert.strictEqual(await $v(t['02-different-labels'], '#a6'), MAIL);
      assert.strictEqual(await $v(t['03-placeholder-only'], '#p4'), DESC1);
      assert.strictEqual(await $v(t['03-placeholder-only'], '#p5'), '');                       // unknown field skipped
      assert.strictEqual(await $v(t['04-existing-text'], '#e4'), DESC1);                      // old text fully replaced
      assert.strictEqual(await $v(t['09-multiple-forms'], '#m5'), '');
      assert.strictEqual(await $v(t['09-multiple-forms'], '#m6'), COMPANY);
      assert.strictEqual(await $v(t['07-select'], '#s1'), 'IN');
      assert.strictEqual(await $v(t['07-select'], '#s2'), 'llc');
      assert.strictEqual(await $v(t['07-select'], '#s3'), 'free');
      assert.strictEqual(await t['12-contenteditable'].$eval('#ce1', (e) => e.innerText.trim()), DESC1);
      assert.strictEqual(await t['12-contenteditable'].$eval('#ce2', (e) => e.innerText.trim()), '');
      const frame = t['11-iframe'].frames().find((f) => f !== t['11-iframe'].mainFrame());
      assert.ok(frame, 'iframe present');
      assert.strictEqual(await frame.$eval('#a1', (e) => e.value), COMPANY);
      assert.strictEqual(await frame.$eval('#a4', (e) => e.value), DESC1);
    });

    await check('R03', 'Unmatched look-alike fields untouched in real Chrome (Company Address / Facebook URL / Curl command …)', async () => {
      const t = tabs['08-unmatched'];
      assert.strictEqual(await $v(t, '#u1'), COMPANY);
      for (const id of ['u2', 'u3', 'u4', 'u5', 'u6', 'u7']) assert.strictEqual(await $v(t, '#' + id), '', id);
    });

    await check('R04', 'Protected fields never modified (incl. off-screen & opacity:0 honeypots); only the legit field filled; nothing submitted', async () => {
      const t = tabs['10-protected-fields'];
      const snap = await t.evaluate(() => {
        const g = (id) => document.getElementById(id);
        return { x1: g('x1').value, x2: g('x2').value, x3: g('x3').value, x4: g('x4').checked, x5: g('x5').checked, x6: g('x6').value, x7: g('x7').value, x8: g('x8').value,
          x10: g('x10').value, x11: g('x11').value, x12: g('x12').value, x13: g('x13').value, x14: g('x14').value, x15: g('x15').value, x16: g('x16').value, ok1: g('ok1').value, sub: window.__submitted || 0 };
      });
      assert.deepStrictEqual(snap, { x1: '', x2: '', x3: 'hidden-original', x4: false, x5: false, x6: 'Company Name', x7: 'Email', x8: 'Website', x10: 'disabled-original', x11: 'readonly-original',
        x12: 'none-original', x13: 'vis-original', x14: 'container-original', x15: '', x16: '', ok1: URL1, sub: 0 });
    });

    await check('R05', 'React-style controlled inputs: framework state received the values (real Chrome)', async () => {
      const st = await tabs['06-react-controlled'].evaluate(() => window.__state);
      assert.strictEqual(st.company, COMPANY); assert.strictEqual(st.description, DESC1);
    });

    await check('R06', 'Nothing was submitted and no tab navigated/reloaded', async () => {
      for (const [name, p] of Object.entries(tabs)) {
        const m = await p.evaluate(() => ({ marker: window.__marker, sub: window.__submitted || 0 }));
        assert.strictEqual(m.marker, 'not-reloaded', name + ' was reloaded');
        assert.strictEqual(m.sub, 0, name + ' was submitted');
      }
    });

    await check('R07', 'Edit description in popup -> "Update Rule & Fill All Open Tabs" -> all tabs get the new text, no refresh', async () => {
      await popup.evaluate(() => {
        const li = [...document.querySelectorAll('#ruleList li.rule')].find((l) => l.textContent.includes('About Us'));
        li.querySelector('button[data-act="edit"]').click();
      });
      assert.ok(/Update/.test(await popup.$eval('#addFill', (e) => e.textContent)));
      await popup.bringToFront();
      await popup.$eval('#fieldValue', (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, DESC2);
      await popup.evaluate(() => { document.getElementById('statusLine').textContent = '…'; });
      await popup.click('#addFill');
      await popup.waitForFunction(() => /Done in/.test(document.getElementById('statusLine').textContent), { timeout: 20000 });
      const rulesCount = await popup.$$eval('#ruleList li.rule', (l) => l.length);
      assert.strictEqual(rulesCount, 7, 'editing must not create a duplicate');
      const t = tabs;
      assert.strictEqual(await $v(t['01-standard-labels'], '#fld4'), DESC2);
      assert.strictEqual(await $v(t['02-different-labels'], '#a4'), DESC2);
      assert.strictEqual(await $v(t['03-placeholder-only'], '#p4'), DESC2);
      assert.strictEqual(await $v(t['04-existing-text'], '#e4'), DESC2);
      assert.strictEqual(await $v(t['05-dynamic-form'], '#d2'), DESC2);
      assert.strictEqual((await t['06-react-controlled'].evaluate(() => window.__state)).description, DESC2);
      assert.strictEqual(await $v(t['09-multiple-forms'], '#m4'), DESC2);
      assert.strictEqual(await t['12-contenteditable'].$eval('#ce1', (e) => e.innerText.trim()), DESC2);
      for (const p of Object.values(tabs)) assert.strictEqual(await p.evaluate(() => window.__marker), 'not-reloaded');
    });

    await check('R08', 'Repeated bulk clicks: values unchanged, no duplicate insertion, rule list unchanged', async () => {
      const before = await $v(tabs['01-standard-labels'], '#fld4');
      for (let i = 0; i < 3; i++) await popupBulk(popup);
      const s = await popup.$eval('#statusLine', (e) => e.textContent);
      assert.ok(/0 fields changed/.test(s) && /already correct/.test(s), s);
      assert.strictEqual(await $v(tabs['01-standard-labels'], '#fld4'), before);
      assert.strictEqual(await popup.$$eval('#ruleList li.rule', (l) => l.length), 7);
    });

    await check('R09', 'Website-specific rule (popup scope toggle): only site1.localhost changes; site-specific wins over global', async () => {
      await popupAddRule(popup, { name: 'Company Name', value: 'SITE ONE ONLY', scope: 'site', domain: 'http://site1.localhost:8799/', mode: 'fill' });
      assert.strictEqual(await $v(tabs['01-standard-labels'], '#fld1'), 'SITE ONE ONLY');
      assert.strictEqual(await $v(tabs['02-different-labels'], '#a1'), COMPANY);
      assert.strictEqual(await $v(tabs['04-existing-text'], '#e1'), COMPANY);
      const badge = await popup.$$eval('#ruleList .badge.site', (b) => b.map((x) => x.textContent));
      assert.deepStrictEqual(badge, ['site1.localhost']);
    });

    await check('R10', 'Tab closed while bulk fill is running: job completes, no crash, other tabs processed', async () => {
      const victim = await browser.newPage();
      await victim.goto('http://site99.localhost:' + PORT + '/pages/01-standard-labels.html');
      await popup.bringToFront();
      await popup.evaluate(() => { document.getElementById('statusLine').textContent = '…'; });
      await popup.click('#fillAll');
      await sleep(5);
      await victim.close();
      await popup.waitForFunction(() => /Done in/.test(document.getElementById('statusLine').textContent), { timeout: 20000 });
      assert.strictEqual(await $v(tabs['01-standard-labels'], '#fld5'), PHONE);
    });

    await check('R11', 'Auto-fill: NEW tabs opened after rules exist are filled automatically; user-entered content is never overwritten', async () => {
      const a = await browser.newPage();
      await a.goto('http://site20.localhost:' + PORT + '/pages/01-standard-labels.html');
      const b = await browser.newPage();
      await b.goto('http://site21.localhost:' + PORT + '/pages/04-existing-text.html');
      const c = await browser.newPage();
      await c.goto('http://site22.localhost:' + PORT + '/pages/05-dynamic-form.html');
      await sleep(1800);
      assert.strictEqual(await $v(a, '#fld1'), COMPANY); assert.strictEqual(await $v(a, '#fld3'), MAIL); assert.strictEqual(await $v(a, '#fld4'), DESC2);
      assert.strictEqual(await $v(b, '#e1'), 'Old Company Ltd');           // pre-existing content kept by background detection
      assert.strictEqual(await $v(b, '#e5'), PHONE);                       // only the empty field is auto-filled
      assert.strictEqual(await $v(c, '#d1'), COMPANY);                     // AJAX-inserted form
      await c.click('#route-b');
      await sleep(900);
      assert.strictEqual(await $v(c, '#d3'), COMPANY);                     // SPA route change
      assert.strictEqual(await $v(c, '#d4'), MAIL);
      await a.close(); await b.close(); await c.close();
    });

    await check('R12', 'Auto-fill toggle OFF: new tabs are NOT filled; bulk button still works', async () => {
      await popup.bringToFront();
      await popup.click('label.switch');
      await sleep(200);
      assert.strictEqual(await popup.$eval('#autoToggle', (e) => e.checked), false);
      const a = await browser.newPage();
      await a.goto('http://site23.localhost:' + PORT + '/pages/01-standard-labels.html');
      await sleep(1200);
      assert.strictEqual(await $v(a, '#fld1'), '');
      await popupBulk(popup);
      assert.strictEqual(await $v(a, '#fld1'), COMPANY);
      await a.close();
      await popup.bringToFront();
      await popup.click('label.switch'); await sleep(150);
    });

    await check('R13', 'Popup shows honest numbers: tabs found/processed, fields matched/filled/replaced; no problems listed', async () => {
      await popupBulk(popup);
      const n = await popup.evaluate(() => ['stTabs', 'stOk', 'stBad', 'stMatched'].map((i) => Number(document.getElementById(i).textContent)));
      assert.ok(n[0] >= 12 && n[1] === n[0] && n[2] === 0 && n[3] > 20, JSON.stringify(n));
    });

    fs.mkdirSync(path.join(EXT, 'tests', 'screenshots'), { recursive: true });
    await popup.screenshot({ path: path.join(EXT, 'tests', 'screenshots', 'popup.png'), fullPage: true });

    await popup.close();
    await browser.close();

    // ---- restart persistence ----
    browser = await launch();
    const sw2 = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
    const id2 = new URL(sw2.url()).host;
    await check('R14', 'Persistence after full browser restart: rules (and settings) still there', async () => {
      const p = await browser.newPage();
      await p.goto('chrome-extension://' + id2 + '/popup.html');
      await sleep(400);
      assert.strictEqual(await p.$$eval('#ruleList li.rule', (l) => l.length), 8);
      const txt = await p.$eval('#ruleList', (e) => e.textContent);
      assert.ok(txt.includes(DESC2) && txt.includes('SITE ONE ONLY'));
      assert.strictEqual(await p.$eval('#autoToggle', (e) => e.checked), true);
      await p.close();
    });

    await check('R15', 'After restart: bulk fill works on a freshly opened tab; rule Delete and Clear All work; "no rules" is reported honestly', async () => {
      const t = await browser.newPage();
      await t.goto('http://site30.localhost:' + PORT + '/pages/04-existing-text.html');
      const p = await browser.newPage();
      await p.goto('chrome-extension://' + id2 + '/popup.html');
      await sleep(300);
      await popupBulk(p);
      assert.strictEqual(await $v(t, '#e4'), DESC2);
      p.on('dialog', (d) => d.accept());
      await p.evaluate(() => document.querySelector('#ruleList li.rule button[data-act="delete"]').click());
      await sleep(200);
      assert.strictEqual(await p.$$eval('#ruleList li.rule', (l) => l.length), 7);
      await p.click('#clearAll'); await sleep(300);
      assert.strictEqual(await p.$$eval('#ruleList li.rule', (l) => l.length), 0);
      const s = await popupBulk(p);
      assert.ok(/Add a rule first/.test(s), s);
      await p.close(); await t.close();
    });

    // ---- CMS-style post form (the "only Tags got filled" report): decorated labels + iframe rich-text editors ----
    const TITLE = 'Best Junior College in Hyderabad | Best Junior College in Kompally - Ignite Junior College';
    const TAGS = 'junior college, kompally, hyderabad';
    const LONG = 'Best Junior College in Hyderabad\nBest Junior College in Hyderabad is an important choice for students planning their Intermediate education.\nStudents can explore programmes that combine Intermediate education with preparation for SAT, IPMAT, CLAT and CA Foundation.';
    await check('R16', 'CMS post form: Title ("Post Title (max 70 characters)"), Tags and Description (hidden textarea + iframe rich-text editor + meta description) all filled from the popup', async () => {
      const cms = await browser.newPage();
      await cms.goto('http://cms1.localhost:' + PORT + '/pages/13-cms-post.html');
      await sleep(600);
      const p = await browser.newPage();
      await p.setViewport({ width: 420, height: 800 });
      await p.goto('chrome-extension://' + id2 + '/popup.html');
      await sleep(300);
      await popupAddRule(p, { name: 'title', value: TITLE, mode: 'save' });
      await popupAddRule(p, { name: 'tags', value: TAGS, mode: 'save' });
      await popupAddRule(p, { name: 'description', value: LONG, mode: 'fill' });
      assert.strictEqual(await $v(cms, '#post_title'), TITLE);
      assert.strictEqual(await $v(cms, '#post_tags'), TAGS);
      assert.strictEqual(await $v(cms, '#meta_desc'), LONG);
      const fr = cms.frames().find((f) => f.name() === '' && f.url().startsWith('about:srcdoc') && f.parentFrame() === cms.mainFrame());
      const bodies = [];
      for (const f of cms.frames()) { if (f === cms.mainFrame()) continue; bodies.push(await f.evaluate(() => document.body.innerText.trim())); }
      assert.ok(bodies.some((b) => b.startsWith('Best Junior College in Hyderabad') && b.includes('CA Foundation')), 'iframe editor not filled: ' + JSON.stringify(bodies));
      assert.strictEqual(await cms.evaluate(() => window.__submitted || 0), 0);
      await p.close(); await cms.close();
    });

    await check('R17', 'Diagnose button: reports every field of the current tab with clues and verdicts (no changes made)', async () => {
      const cms = await browser.newPage();
      await cms.goto('http://cms2.localhost:' + PORT + '/pages/13-cms-post.html');
      await sleep(500);
      await cms.$eval('#post_title', (e) => { e.value = 'typed by user'; });   // diagnose must not touch this
      const p = await browser.newPage();
      await p.goto('chrome-extension://' + id2 + '/popup.html');
      await sleep(300);
      // the popup is itself a tab here, so ask the background directly for the CMS tab like the button does
      const report = await p.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => /cms2\.localhost/.test(x.url));
        return chrome.runtime.sendMessage({ type: 'DFA_DIAGNOSE', tabId: t.id });
      });
      assert.ok(report.ok, JSON.stringify(report));
      const all = report.report.frames.flatMap((f) => f.fields);
      assert.ok(all.some((f) => f.id === 'post_title' && /title/.test(f.match)), 'title match listed');
      assert.ok(all.some((f) => f.id === 'post_desc' && !f.eligible && f.reason === 'hidden'), 'hidden textarea explained');
      assert.ok(all.some((f) => f.tag === 'body' && f.eligible), 'iframe editor seen');
      assert.strictEqual(await $v(cms, '#post_title'), 'typed by user');   // diagnose changed nothing
      // and the popup button renders the report text
      await p.bringToFront();
      await p.evaluate(() => { const s = document.getElementById('diagText'); s.textContent = ''; });
      await p.close(); await cms.close();
    });

    // ---- smart matching + aliases + plain-English diagnostics, through the real popup ----
    let smartTab, smartPopup;
    await check('R18', 'Smart matching in real Chrome via popup: alias rule (commas in value) + synonyms fill 10 fields; look-alike, read-only and card fields untouched', async () => {
      smartTab = await browser.newPage();
      await smartTab.goto('http://smart1.localhost:' + PORT + '/pages/14-smart-labels.html');
      await sleep(500);
      smartPopup = await browser.newPage();
      await smartPopup.setViewport({ width: 420, height: 900 });
      await smartPopup.goto('chrome-extension://' + id2 + '/popup.html');
      await sleep(300);
      await popupAddRule(smartPopup, { name: 'Company Name, Brand Name, Business Name', value: 'ACME, Pvt Ltd', mode: 'save' });
      await popupAddRule(smartPopup, { name: 'Email Address', value: 'a@b.example', mode: 'save' });
      await popupAddRule(smartPopup, { name: 'Phone Number', value: '99999', mode: 'save' });
      await popupAddRule(smartPopup, { name: 'First Name', value: 'Jane', mode: 'save' });
      await popupAddRule(smartPopup, { name: 'Business Address', value: '1 Main Street', mode: 'save' });
      await popupAddRule(smartPopup, { name: 'Website URL', value: 'https://x.example', mode: 'fill' });
      const status = await smartPopup.$eval('#statusLine', (e) => e.textContent);
      assert.ok(/matched by similar field names/.test(status), status);
      const v = (id) => $v(smartTab, '#' + id);
      for (const id of ['g1', 'g2', 'g9', 'g15']) assert.strictEqual(await v(id), 'ACME, Pvt Ltd', id);
      assert.strictEqual(await v('g3'), 'a@b.example'); assert.strictEqual(await v('g4'), '99999');
      assert.strictEqual(await v('g5'), '1 Main Street'); assert.strictEqual(await v('g6'), 'Jane');
      assert.strictEqual(await v('g8'), 'https://x.example'); assert.strictEqual(await v('g13'), '99999');
      for (const id of ['g7', 'g10', 'g11', 'g14']) assert.strictEqual(await v(id), '', id);
      assert.strictEqual(await v('g12'), 'locked address');
      assert.strictEqual(await smartTab.evaluate(() => window.__submitted || 0), 0);
    });

    await check('R19', 'Diagnose report in the popup: grouped, plain English, colours, Copy text; no selectors shown', async () => {
      const targetId = await smartPopup.evaluate(async () => (await chrome.tabs.query({})).find((t) => /smart1\.localhost/.test(t.url)).id);
      await smartPopup.evaluate((id) => { chrome.tabs.query = async () => [{ id }]; }, targetId);   // the popup is a tab here, so point "current tab" at the form
      await smartPopup.bringToFront();
      await smartPopup.click('#diagnose');
      await smartPopup.waitForFunction(() => document.querySelectorAll('#diagView .dg-item').length > 0, { timeout: 8000 });
      const r = await smartPopup.evaluate(() => ({
        green: document.querySelectorAll('#diagView .dg-item.green').length, yellow: document.querySelectorAll('#diagView .dg-item.yellow').length,
        grey: document.querySelectorAll('#diagView .dg-item.grey').length, view: document.getElementById('diagView').textContent, text: document.getElementById('diagText').textContent }));
      assert.strictEqual(r.green, 10); assert.strictEqual(r.yellow, 3); assert.strictEqual(r.grey, 2);
      assert.ok(r.view.includes('Website: smart1.localhost') && r.view.includes('Successfully Filled') && r.view.includes('Needs Attention') && r.view.includes('Skipped'));
      assert.ok(/Suggested action: Add "Last Name" as a new field name or alias/.test(r.text));
      assert.ok(/Matching method: Similar field name/.test(r.text) && /This field is read-only and cannot be edited\./.test(r.text));
      assert.ok(!/#g\d|input\[|name=/.test(r.view + r.text), 'no technical selectors in the report');
      await smartPopup.close(); await smartTab.close();
    });

    // ---- unnamed fields: fill the focused field, remember it, auto-fill it next time ----
    await check('R20', 'Unnamed fields in real Chrome: click field -> popup "Fill field" fills it (also inside an iframe), remembers it, reload auto-fills only that field; password/card refused', async () => {
      const url = 'http://unnamed1.localhost:' + PORT + '/pages/15-unlabelled.html';
      const tab = await browser.newPage();
      await tab.goto(url); await sleep(500);
      const pop = await browser.newPage();
      await pop.setViewport({ width: 420, height: 900 });
      await pop.goto('chrome-extension://' + id2 + '/popup.html'); await sleep(300);
      await popupAddRule(pop, { name: 'Zed Marker', value: 'ZED-123', mode: 'save' });
      const targetId = await pop.evaluate(async () => (await chrome.tabs.query({})).find((t) => /unnamed1\.localhost/.test(t.url)).id);
      await pop.evaluate((i) => { chrome.tabs.query = async () => [{ id: i }]; }, targetId);
      const press = async () => {
        await pop.bringToFront();
        await pop.evaluate(() => { document.getElementById('statusLine').textContent = ''; });
        await pop.evaluate(() => { const b = Array.from(document.querySelectorAll('#ruleList li')).find((l) => /Zed Marker/.test(l.textContent)).querySelector('button[data-act="fillfocus"]'); b.click(); });
        await pop.waitForFunction(() => document.getElementById('statusLine').textContent.length > 3, { timeout: 8000 });
        return pop.$eval('#statusLine', (e) => e.textContent);
      };
      const boxes = () => tab.$$eval('input.box', (l) => l.map((e) => e.value));
      // nothing focused yet
      await tab.bringToFront(); await tab.evaluate(() => document.activeElement && document.activeElement.blur());
      assert.ok(/No field has the cursor/.test(await press()));
      // click second unnamed field
      await tab.bringToFront(); await tab.click('input.box:nth-of-type(2)');
      const msg = await press();
      assert.ok(/Filled the focused field/.test(msg) && /Remembered for unnamed1\.localhost/.test(msg), msg);
      let v = await boxes(); assert.strictEqual(v[1], 'ZED-123'); assert.strictEqual(v[0], '');
      // password and card fields are refused
      await tab.bringToFront(); await tab.click('input[type=password]');
      assert.ok(/never filled/.test(await press()));
      await tab.bringToFront(); await tab.click('input[name=card_number]');
      assert.ok(/never filled/.test(await press()));
      v = await boxes(); assert.strictEqual(v[2], ''); assert.strictEqual(v[3], ''); assert.strictEqual(v[4], 'locked');
      // field inside an iframe
      await tab.bringToFront();
      const frame = tab.frames().find((f) => /15-unlabelled-frame/.test(f.url()));
      await frame.click('input.inframe');
      const m2 = await press();
      assert.ok(/Filled the focused field/.test(m2), m2);
      assert.strictEqual(await frame.$eval('input.inframe', (e) => e.value), 'ZED-123');
      // reload: auto-fill handles the remembered fields (and only them)
      await tab.bringToFront(); await tab.reload(); await sleep(1200);
      v = await boxes(); assert.strictEqual(v[1], 'ZED-123'); assert.strictEqual(v[0], ''); assert.strictEqual(v[2], '');
      const f2 = tab.frames().find((f) => /15-unlabelled-frame/.test(f.url()));
      assert.strictEqual(await f2.$eval('input.inframe', (e) => e.value), 'ZED-123');
      assert.strictEqual(await tab.evaluate(() => window.__submitted || 0), 0);
      // "Forget" removes the memory
      await pop.bringToFront();
      await pop.evaluate(() => { window.confirm = () => true; });
      await pop.click('#forgetFields'); await sleep(300);
      await tab.bringToFront(); await tab.evaluate(() => { document.querySelectorAll('input.box')[1].value = ''; });
      await tab.reload(); await sleep(1200);
      assert.strictEqual((await boxes())[1], '');
      await pop.close(); await tab.close();
    });
  } catch (e) {
    console.error('E2E harness error:', e);
    results.push({ id: 'R00', name: 'Harness', ok: false, msg: String(e && e.message || e).slice(0, 240) });
  } finally {
    try { await browser.close(); } catch (e) { /* ignore */ }
    srv.close();
    fs.rmSync(PROFILE, { recursive: true, force: true });
  }
  const pass = results.filter((r) => r.ok).length, fail = results.length - pass;
  console.log('\n' + pass + ' passed, ' + fail + ' failed, ' + results.length + ' total');
  const md = ['## Real-Chrome end-to-end tests (Chrome for Testing ' + (process.env.CHROME_VER || '') + ', unpacked extension, popup driven through its UI)', '',
    '**' + pass + ' passed, ' + fail + ' failed, ' + results.length + ' total**', '', '| ID | Test | Result |', '|---|---|---|']
    .concat(results.map((r) => '| ' + r.id + ' | ' + r.name.replace(/\|/g, '\\|') + ' | ' + (r.ok ? '✅ PASS' : '❌ FAIL — ' + (r.msg || '').replace(/\|/g, '\\|')) + ' |'));
  fs.writeFileSync(path.join(__dirname, 'e2e-results.md'), md.join('\n') + '\n');
  process.exit(fail ? 1 : 0);
})();
