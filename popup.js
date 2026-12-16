/**
 * popup.js — the extension's workspace: create/edit/order/delete rules, toggle auto-fill, run bulk fill.
 * The same page runs as the toolbar popup, in the side panel (?view=panel) and as the panel pinned on the page (?view=overlay).
 * All rule changes are written to chrome.storage immediately. Bulk fill is executed by background.js.
 */
(function () {
  'use strict';

  const S = DFA.storage;
  const $ = (id) => document.getElementById(id);
  const VIEW = (function () {
    try { const v = new URLSearchParams(location.search).get('view'); return v === 'panel' || v === 'overlay' || v === 'tab' ? v : 'popup'; } catch (e) { return 'popup'; }
  })();
  document.documentElement.dataset.view = VIEW === 'tab' ? 'panel' : VIEW;   // a full tab uses the roomy panel layout
  const QS = (function () { try { return new URLSearchParams(location.search); } catch (e) { return new Map(); } })();
  const WANTS_IMPORT = QS.get('import') === '1';
  const WANTS_EXPORT = QS.get('export') || '';

  // After an extension reload, a copy of this page that is still open (pinned panel, side panel) is cut off from
  // Chrome and every storage call fails. Say so once instead of throwing errors.
  window.addEventListener('unhandledrejection', (e) => {
    const m = String((e.reason && e.reason.message) || e.reason || '');
    if (!/context invalidated|extension was reloaded/i.test(m)) return;
    e.preventDefault();
    try { setStatus('The extension was reloaded. Close this and open the assistant again.', 'warn'); } catch (err) { /* ignore */ }
  });

  const el = {
    autoToggle: $('autoToggle'), editorTitle: $('editorTitle'), cancelEdit: $('cancelEdit'),
    fieldName: $('fieldName'), fieldValue: $('fieldValue'), scopeGlobal: $('scopeGlobal'), scopeSite: $('scopeSite'),
    domain: $('domain'), formError: $('formError'), addFill: $('addFill'), saveOnly: $('saveOnly'),
    fillAll: $('fillAll'), statusLine: $('statusLine'), bar: $('bar'), barFill: $('barFill'),
    stTabs: $('stTabs'), stOk: $('stOk'), stBad: $('stBad'), stMatched: $('stMatched'), stFilled: $('stFilled'),
    stReplaced: $('stReplaced'), stSame: $('stSame'), stLeft: $('stLeft'), stNoRule: $('stNoRule'),
    problems: $('problems'), problemsSummary: $('problemsSummary'), problemList: $('problemList'),
    ruleList: $('ruleList'), ruleCount: $('ruleCount'), emptyRules: $('emptyRules'), clearAll: $('clearAll'),
  };

  const LABEL = { add: 'Save and fill open tabs', save: 'Save', update: 'Update and fill open tabs', updateOnly: 'Update' };
  const state = { rules: [], editingId: null, activeDomain: '', busy: false, draftTimer: null, dragId: null };

  /* ---------------- helpers ---------------- */

  function mk(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function icon(path) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path'); p.setAttribute('d', path); svg.appendChild(p);
    return svg;
  }
  function setStatus(text, kind) {
    el.statusLine.textContent = text;
    el.statusLine.className = 'status-line' + (kind ? ' ' + kind : '');
  }
  function showFormError(msg) {
    el.formError.textContent = msg || '';
    el.formError.classList.toggle('hidden', !msg);
  }
  function currentScope() { return el.scopeSite.checked ? 'site' : 'global'; }
  function setScope(scope) {
    el.scopeSite.checked = scope === 'site';
    el.scopeGlobal.checked = scope !== 'site';
    el.domain.classList.toggle('hidden', scope !== 'site');
    if (scope === 'site' && !el.domain.value.trim()) el.domain.value = state.activeDomain;
  }
  function setBusy(b) {
    state.busy = b;
    el.fillAll.disabled = b; el.addFill.disabled = b;
  }
  const ruleName = (r) => (r.terms && r.terms.length ? r.terms : S.parseTerms(r.nameText))[0] || r.nameText;

  /** The tab the user is working in. Pinned on a page, that is the page we sit on. */
  async function activeTab() {
    if (VIEW === 'overlay' && chrome.tabs.getCurrent) {
      try { const t = await chrome.tabs.getCurrent(); if (t) return t; } catch (e) { /* fall through */ }
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  /* ---------------- sections ---------------- */

  const TABS = ['rules', 'buttons', 'workspaces', 'report'];
  function showTab(name, focus) {
    if (!TABS.includes(name)) name = 'rules';
    TABS.forEach((t) => {
      const on = t === name, b = $('tab-' + t);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
      $('p-' + t).hidden = !on;
    });
    if (name === 'report') $('reportDot').classList.add('hidden');
    document.querySelector('main').scrollTop = 0;
    try { localStorage.setItem('dfa_tab', name); } catch (e) { /* storage blocked */ }
  }
  function wireTabs() {
    let last = '';
    try { last = localStorage.getItem('dfa_tab') || ''; } catch (e) { /* storage blocked */ }
    showTab(last);
    document.querySelectorAll('.tabs [role=tab]').forEach((b, i) => {
      b.addEventListener('click', () => showTab(b.dataset.tab));
      b.addEventListener('keydown', (e) => {
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
        if (to == null) return;
        e.preventDefault();
        showTab(TABS[(to + TABS.length) % TABS.length], true);
      });
    });
  }
  /** The editor stays out of the way until you add or edit a rule. With no rules it is always open. */
  function openEditor(open) {
    $('editor').classList.toggle('closed', !open && state.rules.length > 0);
    $('closeEditor').classList.toggle('hidden', !state.rules.length || !!state.editingId);
  }

  /* ---------------- confirm dialog (replaces window.confirm) ---------------- */

  const MARK = {
    danger: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5',
    info: 'M8 2.5 13.5 5v6L8 13.5 2.5 11V5L8 2.5ZM2.5 5 8 7.5 13.5 5M8 7.5v6',
  };
  function confirmDialog({ title, body, ok, preview, kind }) {
    const dlg = $('confirmDlg');
    if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve(window.confirm(title + '\n\n' + body));
    $('dlgTitle').textContent = title;
    $('dlgBody').textContent = body;
    $('dlgOk').textContent = ok || 'Delete';
    const k = kind === 'info' ? 'info' : 'danger';
    $('dlgOk').className = 'btn ' + (k === 'info' ? 'primary' : 'danger');
    $('dlgMark').className = 'dlg-mark' + (k === 'info' ? ' info' : '');
    $('dlgMark').querySelector('path').setAttribute('d', MARK[k]);
    const pv = $('dlgPreview');
    pv.textContent = '';
    pv.classList.toggle('hidden', !preview);
    if (preview) pv.append(mk('b', '', preview.title), mk('span', '', preview.text));
    return new Promise((resolve) => {
      const done = () => { dlg.removeEventListener('close', done); resolve(dlg.returnValue === 'ok'); };
      dlg.returnValue = 'cancel';
      dlg.addEventListener('close', done);
      dlg.showModal();
      $('dlgCancel').focus();   // the safe choice has focus, so Enter never deletes by accident
    });
  }

  /* ---------------- keyboard shortcut labels ---------------- */

  function keysInto(node, shortcut) {
    node.textContent = '';
    if (!shortcut) { node.appendChild(mk('kbd', '', 'not set')); return; }
    const mac = /Mac/i.test(navigator.platform || '');
    shortcut.split('+').forEach((k) => node.appendChild(mk('kbd', '', mac ? k.replace('Alt', '⌥').replace('Shift', '⇧').replace('Ctrl', '⌃').replace('Command', '⌘') : k)));
  }
  async function showShortcuts() {
    const fallback = { 'fill-all-open-tabs': 'Alt+Shift+F', 'fill-focused-field': 'Alt+Shift+K', 'teach-button': 'Alt+Shift+J' };
    const found = Object.assign({}, fallback);
    try {
      if (chrome.commands && chrome.commands.getAll) (await chrome.commands.getAll()).forEach((c) => { if (c.name in found) found[c.name] = c.shortcut || ''; });
    } catch (e) { /* use defaults */ }
    keysInto($('fillAllKeys'), found['fill-all-open-tabs']);
    keysInto($('fillFieldKeys'), found['fill-focused-field']);
    keysInto($('teachKeys'), found['teach-button']);
    $('keyWarn').classList.toggle('hidden', !!found['fill-focused-field']);
    state.fieldShortcut = found['fill-focused-field'];
  }

  /* ---------------- view mode: popup / side panel / window ---------------- */

  function paintView(mode) {
    document.querySelectorAll('.view-btn').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.view === mode)));
  }
  async function chooseView(mode) {
    paintView(mode);
    // sidePanel.open() only works inside the click itself, so it goes first, before anything is awaited.
    const opening = mode === 'panel' && mode !== VIEW && chrome.sidePanel && chrome.sidePanel.open && state.windowId != null
      ? chrome.sidePanel.open({ windowId: state.windowId }) : null;
    await S.setSettings({ viewMode: mode });
    if (mode === VIEW) return;
    try {
      if (opening) {
        try { await opening; if (VIEW !== 'panel') window.close(); }
        catch (e) { setStatus('Side panel is on. Click the toolbar icon to open it.', 'ok'); }
        return;
      }
      if (mode === 'panel') { setStatus('Side panel is on. Click the toolbar icon to open it.', 'ok'); return; }
      if (mode === 'overlay') {
        const tab = await activeTab();
        const res = await chrome.runtime.sendMessage({ type: 'DFA_OVERLAY_SHOW', tabId: tab && tab.id });
        if (res && res.ok) { if (VIEW === 'popup' || (VIEW === 'panel' && !(await chrome.tabs.getCurrent()))) window.close(); }   // the side panel makes way too
        else setStatus('The popup will stay open from now on. ' + (res && res.error ? 'It could not appear here: ' + res.error + '. Open a normal website and click the toolbar icon.' : 'Reload the extension on chrome://extensions, then click the toolbar icon on a website.'), 'warn');
        return;
      }
      setStatus(mode === 'panel' ? 'Side panel is on.' : 'From now on the toolbar icon opens a popup.' + (VIEW === 'panel' ? ' You can close this panel.' : ''), 'ok');
    } catch (e) {
      setStatus('Could not switch: ' + String(e && e.message || e), 'err');
    }
  }

  /* ---------------- rule list ---------------- */

  function renderRules() {
    const rules = state.rules;   // stored order is the order you set; edits never move a rule
    el.ruleList.textContent = '';
    el.ruleCount.textContent = String(rules.length);
    el.emptyRules.classList.toggle('hidden', rules.length > 0);
    el.clearAll.classList.toggle('hidden', rules.length === 0);
    openEditor(!$('editor').classList.contains('closed'));

    rules.forEach((r, i) => {
      const li = mk('li', 'rule' + (r.id === state.editingId ? ' editing' : ''));
      li.dataset.id = r.id;
      li.draggable = true;

      const order = mk('div', 'rule-order');
      const up = mk('button', 'move'); up.type = 'button'; up.dataset.act = 'up'; up.disabled = i === 0;
      up.setAttribute('aria-label', 'Move ' + ruleName(r) + ' up'); up.appendChild(icon('M4 10l4-4 4 4'));
      const num = mk('span', 'rule-num', String(i + 1));
      num.title = 'Drag to reorder';
      const down = mk('button', 'move'); down.type = 'button'; down.dataset.act = 'down'; down.disabled = i === rules.length - 1;
      down.setAttribute('aria-label', 'Move ' + ruleName(r) + ' down'); down.appendChild(icon('M4 6l4 4 4-4'));
      order.append(up, num, down);

      const body = mk('div', 'rule-body');
      const top = mk('div', 'rule-top');
      const chips = mk('div', 'chips');
      (r.terms && r.terms.length ? r.terms : S.parseTerms(r.nameText)).forEach((t) => chips.appendChild(mk('span', 'chip', t)));
      top.append(chips);
      if (r.scope === 'site') { const badge = mk('span', 'badge site', r.domain); badge.title = 'Only on ' + r.domain; chips.appendChild(badge); }

      const val = mk('div', 'rule-value', r.value); val.title = r.value;

      const actions = mk('div', 'rule-actions');
      const act = (cls, label, path) => { const b = mk('button', 'icon-btn' + cls); b.setAttribute('aria-label', label + ' ' + ruleName(r)); b.title = label; b.appendChild(icon(path)); return b; };
      const fillBtn = act('', 'Fill the focused field with', 'M2.5 4.5h11v7h-11zM5 6.5v3M7.5 8h3.5'); fillBtn.type = 'button'; fillBtn.dataset.act = 'fillfocus';
      fillBtn.title = 'Fill the field your cursor is in' + (state.fieldShortcut ? ' (or press ' + state.fieldShortcut + ' on the page)' : '');
      const edit = act('', 'Edit', 'M3 13l.6-2.8 7-7 2.2 2.2-7 7L3 13ZM9.3 4.5l2.2 2.2'); edit.type = 'button'; edit.dataset.act = 'edit';
      const del = act(' danger', 'Delete', 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5'); del.type = 'button'; del.dataset.act = 'delete';
      actions.append(fillBtn, edit, del);

      body.append(top, val);
      li.append(order, body, actions);
      el.ruleList.appendChild(li);
    });
  }

  async function reloadRules() {
    state.rules = await S.getRules();
    renderRules();
    if (typeof renderWorkspaces === 'function' && $('wsName')) renderWorkspaces();
  }

  async function moveRule(id, delta) {
    const from = state.rules.findIndex((r) => r.id === id);
    if (from < 0) return;
    const to = from + delta;
    if (to < 0 || to >= state.rules.length) return;
    state.rules = await S.moveRule(id, to);
    renderRules();
    const btn = el.ruleList.querySelector('li[data-id="' + id + '"] button[data-act="' + (delta < 0 ? 'up' : 'down') + '"]');
    if (btn && !btn.disabled) btn.focus();
    setStatus(ruleName(state.rules[to]) + ' is now rule ' + (to + 1) + '.', 'ok');
  }

  /** Drag and drop on the rule list (number column is the visual handle; whole card is draggable). */
  function wireDrag() {
    const clear = () => el.ruleList.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    el.ruleList.addEventListener('dragstart', (e) => {
      const li = e.target.closest && e.target.closest('li.rule');
      if (!li) return;
      state.dragId = li.dataset.id;
      li.classList.add('dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', li.dataset.id); } catch (err) { /* ignore */ }
    });
    el.ruleList.addEventListener('dragover', (e) => {
      if (!state.dragId) return;
      const li = e.target.closest('li.rule');
      if (!li || li.dataset.id === state.dragId) return;
      e.preventDefault();
      const box = li.getBoundingClientRect();
      const after = e.clientY > box.top + box.height / 2;
      clear();
      li.classList.add(after ? 'drop-after' : 'drop-before');
    });
    el.ruleList.addEventListener('drop', async (e) => {
      if (!state.dragId) return;
      e.preventDefault();
      const li = e.target.closest('li.rule');
      const id = state.dragId;
      if (!li || li.dataset.id === id) return;
      const after = li.classList.contains('drop-after');
      const ids = state.rules.map((r) => r.id).filter((x) => x !== id);
      let to = ids.indexOf(li.dataset.id) + (after ? 1 : 0);
      state.rules = await S.moveRule(id, to);
      renderRules();
      to = state.rules.findIndex((r) => r.id === id);
      setStatus(ruleName(state.rules[to]) + ' is now rule ' + (to + 1) + '.', 'ok');
    });
    el.ruleList.addEventListener('dragend', () => {
      state.dragId = null;
      clear();
      el.ruleList.querySelectorAll('.dragging').forEach((n) => n.classList.remove('dragging'));
    });
  }

  /** Live preview of how the field-name box will be split into aliases. */
  function renderAliasPreview() {
    const box = $('aliasPreview');
    if (!box) return;
    box.textContent = '';
    const terms = S.parseTerms(el.fieldName.value);
    if (!terms.length) return;
    terms.forEach((t) => box.appendChild(mk('span', 'chip', t)));
    if (terms.length > 1) box.appendChild(mk('span', 'count-note', terms.length + ' names, one value'));
  }

  /* ---------------- editor ---------------- */

  function resetEditor(keepScope) {
    state.editingId = null;
    el.fieldName.value = ''; el.fieldValue.value = '';
    el.editorTitle.textContent = 'New rule';
    el.cancelEdit.classList.add('hidden');
    el.addFill.textContent = LABEL.add;
    el.saveOnly.textContent = LABEL.save;
    showFormError('');
    if (!keepScope) { el.domain.value = ''; setScope('global'); }
    renderAliasPreview();
    renderRules();
    persistDraft();
  }

  function flashEditor() {
    const ed = $('editor');
    ed.classList.remove('flash'); void ed.offsetWidth; ed.classList.add('flash');
    if (ed.scrollIntoView) ed.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  function startEdit(id) {
    const r = state.rules.find((x) => x.id === id);
    if (!r) return;
    state.editingId = id;
    showTab('rules'); openEditor(true);
    el.fieldName.value = r.nameText;
    el.fieldValue.value = r.value;
    el.domain.value = r.scope === 'site' ? r.domain : '';
    setScope(r.scope);
    el.editorTitle.textContent = 'Editing rule ' + (state.rules.indexOf(r) + 1);
    el.cancelEdit.classList.remove('hidden');
    el.addFill.textContent = LABEL.update;
    el.saveOnly.textContent = LABEL.updateOnly;
    showFormError('');
    renderAliasPreview();
    renderRules();
    el.fieldValue.focus();
    el.fieldValue.setSelectionRange(el.fieldValue.value.length, el.fieldValue.value.length);
    if (el.fieldName.scrollIntoView) el.fieldName.scrollIntoView({ block: 'nearest' });
  }

  /** "Add rule" from the Diagnose report: field name is filled in for you, cursor goes to the value. */
  function startRuleFor(label) {
    if (state.editingId) resetEditor(true);
    showTab('rules'); openEditor(true);
    el.fieldName.value = label;
    renderAliasPreview();
    showFormError('');
    persistDraft();
    flashEditor();
    el.fieldValue.focus();
    setStatus('Field name "' + label + '" added. Type the value and save.', 'ok');
  }

  async function saveRule(thenFill) {
    if (state.busy) return;
    const input = { id: state.editingId, nameText: el.fieldName.value, value: el.fieldValue.value, scope: currentScope(), domain: el.domain.value };
    const v = S.validateRuleInput(input);
    if (!v.ok) { showFormError(v.error); return; }
    showFormError('');
    setBusy(true); // blocks double clicks while the write is in flight
    try {
      const res = await S.upsertRule(input);
      await reloadRules();
      const wasEdit = !!state.editingId;
      const verb = state.editingId ? 'updated' : res.created ? 'added' : 'updated (identical rule already existed)';
      resetEditor(true);
      el.fieldName.value = ''; el.fieldValue.value = '';
      renderAliasPreview();
      if (wasEdit) openEditor(false); else if (!thenFill) el.fieldName.focus();   // adding: stay ready for the next one
      if (thenFill) { setBusy(false); await fillAll('Rule ' + verb + '. '); }
      else setStatus('Rule ' + verb + '. Saved to browser storage.', 'ok');
    } catch (e) {
      showFormError(String(e && e.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(id) {
    const r = state.rules.find((x) => x.id === id);
    if (!r) return;
    const yes = await confirmDialog({
      title: 'Delete this rule?',
      body: 'Fields it fills will be left alone from now on. Remembered fields that use it are forgotten too.',
      ok: 'Delete rule',
      preview: { title: (r.terms && r.terms.length ? r.terms : S.parseTerms(r.nameText)).join(', '), text: String(r.value).replace(/\s+/g, ' ') },
    });
    if (!yes) return;
    await S.deleteRule(id);
    if (state.editingId === id) resetEditor(true);
    await reloadRules();
    setStatus('Rule deleted.', 'ok');
  }

  /* ---------------- workspaces ---------------- */

  const ws = { list: [], activeId: null, formMode: null, renamingId: null };
  const sigOf = (rules) => JSON.stringify((rules || []).map((r) => [r.nameText, r.value, r.scope, r.domain || '']));
  const fmtDate = (t) => { try { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); } catch (e) { return ''; } };
  const activeWs = () => ws.list.find((w) => w.id === ws.activeId) || null;
  function isDirty() { const a = activeWs(); return !!a && sigOf(a.rules) !== sigOf(state.rules); }

  async function reloadWorkspaces() {
    ws.list = await S.getWorkspaces();
    ws.activeId = await S.getActiveWorkspace();
    renderWorkspaces();
  }

  function renderWorkspaces() {
    const a = activeWs();
    const name = $('wsName'), st = $('wsState');
    name.textContent = a ? a.name : state.rules.length ? 'Not saved as a workspace' : 'No rules yet';
    name.classList.toggle('none', !a);
    name.title = a ? a.name : '';
    st.className = 'ws-state';
    st.textContent = '';
    if (a) { const d = isDirty(); st.classList.add(d ? 'dirty' : 'saved'); st.textContent = d ? 'Unsaved changes' : 'Saved'; }
    $('wsSave').disabled = !state.rules.length || (!!a && !isDirty());
    $('wsSaveAs').disabled = !state.rules.length;
    $('wsSave').title = a ? 'Save the current rules into "' + a.name + '"' : 'Save the current rules as a workspace';
    $('wsCount').textContent = String(ws.list.length);
    $('wsEmpty').classList.toggle('hidden', ws.list.length > 0);

    const ul = $('wsList');
    ul.textContent = '';
    ws.list.slice().sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0)).forEach((w) => {
      const li = mk('li', 'ws-item' + (w.id === ws.activeId ? ' active' : '') + (w.id === ws.renamingId ? ' renaming' : ''));
      li.dataset.id = w.id;
      const n = (w.rules || []).length;
      const nm = mk('span', 'ws-item-name', w.name); nm.title = w.name;
      const meta = mk('span', 'ws-item-meta', n + ' rule' + (n === 1 ? '' : 's') + ' · ' + fmtDate(w.updatedAt));
      const acts = mk('span', 'ws-item-actions');
      const btn = (act, text, cls) => { const b = mk('button', 'link' + (cls ? ' ' + cls : ''), text); b.type = 'button'; b.dataset.wsAct = act; b.setAttribute('aria-label', text + ' ' + w.name); return b; };
      acts.append(btn('load', w.id === ws.activeId ? 'Reload' : 'Load', 'fill'), btn('export', 'Export'), btn('copy', 'Copy'), btn('rename', 'Rename'), btn('delete', 'Delete', 'danger'));
      li.append(nm, meta);
      if (w.id === ws.renamingId) {
        const f = mk('form', 'ws-rename');
        const inp = mk('input'); inp.type = 'text'; inp.value = w.name; inp.maxLength = 60; inp.setAttribute('aria-label', 'New name');
        const ok = mk('button', 'btn small solid', 'Rename'); ok.type = 'submit';
        const no = mk('button', 'btn small', 'Cancel'); no.type = 'button'; no.dataset.wsAct = 'rename-cancel';
        f.append(inp, ok, no);
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try { await S.renameWorkspace(w.id, inp.value); ws.renamingId = null; await reloadWorkspaces(); setStatus('Workspace renamed.', 'ok'); }
          catch (err) { setStatus(String(err && err.message || err), 'err'); }
        });
        li.append(f);
        setTimeout(() => { inp.focus(); inp.select(); }, 0);
      } else li.append(acts);
      ul.appendChild(li);
    });
  }

  function openWsForm(mode) {
    ws.formMode = mode;
    $('wsForm').classList.remove('hidden');
    const a = activeWs();
    $('wsInput').value = mode === 'saveas' && a ? a.name + ' copy' : '';
    $('wsInput').focus();
    $('wsInput').select();
  }
  function closeWsForm() { ws.formMode = null; $('wsForm').classList.add('hidden'); }

  async function saveWorkspaceAs(name) {
    try {
      const n = String(name || '').trim();
      const existing = ws.list.find((w) => w.name.toLowerCase() === n.toLowerCase());
      if (existing && existing.id !== ws.activeId) {
        const yes = await confirmDialog({ kind: 'info', title: 'Replace "' + existing.name + '"?', body: 'A workspace with this name already exists. Its rules will be replaced with the current ones.', ok: 'Replace' });
        if (!yes) return;
      }
      const res = await S.saveWorkspace(n);
      closeWsForm();
      await reloadWorkspaces();
      setStatus('Saved ' + state.rules.length + ' rule' + (state.rules.length === 1 ? '' : 's') + ' as "' + res.workspace.name + '".', 'ok');
    } catch (e) { setStatus(String(e && e.message || e), 'err'); }
  }

  async function loadWorkspaceById(id) {
    const w = ws.list.find((x) => x.id === id);
    if (!w) return;
    const cur = state.rules.length;
    const unsaved = cur && (!activeWs() || isDirty());
    if (cur) {
      const yes = await confirmDialog({
        kind: 'info',
        title: 'Load "' + w.name + '"?',
        body: 'Your current ' + cur + ' rule' + (cur === 1 ? ' is' : 's are') + ' replaced by its ' + (w.rules || []).length + '.' +
          (unsaved ? ' The current rules are not saved in any workspace, so save them first if you want them back later.' : ''),
        ok: 'Load workspace',
      });
      if (!yes) return;
    }
    try {
      const res = await S.loadWorkspace(id);
      if (state.editingId) resetEditor(true);
      await reloadRules();
      await reloadWorkspaces();
      refreshForgetButton();
      setStatus('Loaded "' + res.workspace.name + '": ' + res.count + ' rule' + (res.count === 1 ? '' : 's') + '. Press Fill / replace to apply them to open tabs.', 'ok');
    } catch (e) { setStatus(String(e && e.message || e), 'err'); }
  }

  const EXPORT_FOLDER = 'Form Assistant';
  /** Status line with a small action button after the text (e.g. "Show in folder"). */
  function statusWithAction(text, kind, label, fn) {
    setStatus(text, kind);
    const b = mk('button', 'link status-act', label); b.type = 'button';
    b.addEventListener('click', fn);
    el.statusLine.appendChild(b);
  }
  const slugOf = (w) => w.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
  const fileText = (w) => JSON.stringify(S.workspaceToFile(w), null, 2) + '\n';

  /** Wait for a download to finish (the user may be sitting in Chrome's Save dialog), up to 3 minutes. */
  function waitForDownload(id) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = async () => {
        let d = null;
        try { [d] = await chrome.downloads.search({ id }); } catch (e) { /* ignore */ }
        if (!d || d.state !== 'in_progress' || Date.now() - started > 180000) resolve(d);
        else setTimeout(tick, 250);
      };
      tick();
    });
  }

  function saveWithAnchor(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = mk('a'); a.href = url; a.download = filename.split('/').pop();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /**
   * Export a workspace to a file. The popup hands this to a full tab first: Chrome may show a Save dialog
   * (when "Ask where to save each file" is on) and a dialog closes the popup, which cancelled the export.
   */
  async function exportWorkspace(id) {
    const w = ws.list.find((x) => x.id === id);
    if (!w) return;
    if (VIEW === 'popup') {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?view=tab&export=' + encodeURIComponent(id)) });
      window.close();
      return;
    }
    const filename = EXPORT_FOLDER + '/' + slugOf(w) + '.form-workspace.json';
    const text = fileText(w);
    if (!chrome.downloads || !chrome.downloads.download) {
      saveWithAnchor(filename, text);
      setStatus('Saved "' + w.name + '" as ' + filename.split('/').pop() + ' in your Downloads folder.', 'ok');
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    try {
      setStatus('Saving "' + w.name + '"… If Chrome asks where to save, pick a folder you will find again.');
      const dlId = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
      const d = await waitForDownload(dlId);
      if (d && d.state === 'complete') {
        const shown = String(d.filename || filename).split(/[\\/]/).slice(-2).join(' › ');
        statusWithAction('Exported "' + w.name + '" to ' + shown + '. In the other profile: All workspaces › Import file.', 'ok',
          'Show in folder', () => { try { chrome.downloads.show(dlId); } catch (e) { /* ignore */ } });
      } else if (d && d.error === 'USER_CANCELED') {
        setStatus('Export cancelled. You can also use Copy and paste the workspace into the other profile.', 'warn');
      } else {
        throw new Error((d && d.error) || 'the download did not finish');
      }
    } catch (e) {
      statusWithAction('Export failed (' + String(e && e.message || e) + '). Use Copy instead, then Paste text in the other profile.', 'err',
        'Copy now', () => copyWorkspace(id));
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  /** No file needed: the workspace goes to the clipboard and is pasted into the other profile. */
  async function copyWorkspace(id) {
    const w = ws.list.find((x) => x.id === id);
    if (!w) return;
    try {
      await navigator.clipboard.writeText(fileText(w));
      setStatus('Copied "' + w.name + '". In the other profile: All workspaces › Paste text, then paste.', 'ok');
    } catch (e) {
      setStatus('Could not copy to the clipboard: ' + String(e && e.message || e), 'err');
    }
  }

  function openPaste() {
    $('wsPasteForm').classList.remove('hidden');
    $('wsPasteText').value = '';
    $('wsPasteText').focus();
  }
  async function importPasted() {
    try {
      const parsed = S.parseWorkspaceFile($('wsPasteText').value);
      const w = await S.importWorkspace(parsed);
      $('wsPasteForm').classList.add('hidden');
      showTab('workspaces');
      await reloadWorkspaces();
      setStatus('Imported "' + w.name + '" with ' + w.rules.length + ' rule' + (w.rules.length === 1 ? '' : 's') + '. Press Load to use it.', 'ok');
    } catch (e) { setStatus('Paste failed: ' + String(e && e.message || e), 'err'); }
  }

  /** Chrome closes the popup as soon as a file dialog opens, so importing happens in a full tab instead. */
  function startImport() {
    if (VIEW === 'popup') {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?view=tab&import=1') });
      window.close();
      return;
    }
    $('wsFile').click();
  }

  async function importFile(file) {
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('That file is too large to be a workspace.');
      const parsed = S.parseWorkspaceFile(await file.text());
      const w = await S.importWorkspace(parsed);
      showTab('workspaces');
      await reloadWorkspaces();
      setStatus('Imported "' + w.name + '" with ' + w.rules.length + ' rule' + (w.rules.length === 1 ? '' : 's') + '. Press Load to use it.', 'ok');
    } catch (e) { setStatus('Import failed: ' + String(e && e.message || e), 'err'); }
    finally { $('wsFile').value = ''; }
  }

  function wireWorkspaces() {
    $('wsSave').addEventListener('click', () => { const a = activeWs(); if (a) saveWorkspaceAs(a.name); else openWsForm('save'); });
    $('wsSaveAs').addEventListener('click', () => openWsForm('saveas'));
    $('wsForm').addEventListener('submit', (e) => { e.preventDefault(); saveWorkspaceAs($('wsInput').value); });
    $('wsFormCancel').addEventListener('click', closeWsForm);
    $('wsInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeWsForm(); } });
    $('wsImport').addEventListener('click', startImport);
    $('wsPaste').addEventListener('click', openPaste);
    $('wsPasteForm').addEventListener('submit', (e) => { e.preventDefault(); importPasted(); });
    $('wsPasteCancel').addEventListener('click', () => $('wsPasteForm').classList.add('hidden'));
    // dropping a workspace file anywhere on the workspace card imports it too
    const card = $('wsCard');
    card.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); card.classList.add('drop'); } });
    card.addEventListener('dragleave', (e) => { if (!card.contains(e.relatedTarget)) card.classList.remove('drop'); });
    card.addEventListener('drop', (e) => { e.preventDefault(); card.classList.remove('drop'); importFile(e.dataTransfer.files && e.dataTransfer.files[0]); });
    $('wsFile').addEventListener('change', () => importFile($('wsFile').files && $('wsFile').files[0]));
    $('wsList').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-ws-act]');
      const li = e.target.closest('li.ws-item');
      if (!b || !li) return;
      const id = li.dataset.id, act = b.dataset.wsAct;
      if (act === 'load') loadWorkspaceById(id);
      else if (act === 'export') exportWorkspace(id);
      else if (act === 'copy') copyWorkspace(id);
      else if (act === 'rename') { ws.renamingId = id; renderWorkspaces(); }
      else if (act === 'rename-cancel') { ws.renamingId = null; renderWorkspaces(); }
      else if (act === 'delete') {
        const w = ws.list.find((x) => x.id === id);
        const yes = await confirmDialog({ title: 'Delete workspace "' + w.name + '"?', body: 'Only the saved copy is removed. The rules you are using now stay as they are.', ok: 'Delete workspace' });
        if (!yes) return;
        await S.deleteWorkspace(id);
        await reloadWorkspaces();
        setStatus('Workspace deleted.', 'ok');
      }
    });
  }

  /* ---------------- bulk fill ---------------- */

  function renderProgress(p) {
    el.stTabs.textContent = p.discovered;
    el.stOk.textContent = p.ok;
    el.stBad.textContent = p.inaccessible + p.failed + p.closed + p.discarded;
    el.stMatched.textContent = p.totals.matched;
    el.stFilled.textContent = p.totals.filled;
    el.stReplaced.textContent = p.totals.replaced;
    el.stSame.textContent = p.totals.unchanged;
    el.stLeft.textContent = p.totals.skipped + p.totals.failed + (p.totals.ambiguous || 0);
    el.stNoRule.textContent = p.totals.unmatched;
    el.bar.classList.toggle('hidden', !!p.finished);
    el.barFill.style.width = (p.discovered ? Math.round((p.finishedTabs / p.discovered) * 100) : 100) + '%';
    if (!p.finished) setStatus('Processing… ' + p.finishedTabs + ' of ' + p.discovered + ' tabs done.');
    else if (p.clicking && p.clicks) setStatus('Clicking buttons… ' + p.clicks.done + ' of ' + p.clicks.planned + ' tabs' + (p.clicks.delaySec ? ' (' + p.clicks.delaySec + ' s pause between tabs)' : '') + '.');
  }

  function renderProblems(p) {
    el.problemList.textContent = '';
    const labels = { inaccessible: 'Blocked', failed: 'Failed', closed: 'Closed', discarded: 'Sleeping' };
    const items = p.tabs.filter((t) => t.status !== 'ok' || t.stats.failed > 0 || (t.notes && t.notes.length));
    for (const t of items) {
      const li = document.createElement('li');
      const b = mk('b', '', (t.status === 'ok' ? 'Field issue' : labels[t.status] || t.status) + ' · ' + (t.host || t.title || 'tab ' + t.tabId) + ': ');
      li.append(b, mk('span', '', t.status === 'ok' ? t.notes.join('; ') : t.error));
      el.problemList.appendChild(li);
    }
    el.problems.classList.toggle('hidden', items.length === 0);
    el.problemsSummary.textContent = items.length + ' tab' + (items.length === 1 ? '' : 's') + ' need attention';
    if (items.length) el.problems.open = true;
    $('reportDot').classList.toggle('hidden', !items.length || !$('p-report').hidden);
  }

  function summarise(p) {
    const changed = p.totals.filled + p.totals.replaced;
    const bad = p.inaccessible + p.failed + p.closed + p.discarded;
    if (p.discovered === 0) return { kind: 'warn', text: 'No open http/https tabs found (' + p.ignored + ' browser/internal tab(s) ignored). Open your websites first.' };
    let text = 'Done in ' + (p.durationMs / 1000).toFixed(1) + 's: ' + p.ok + ' of ' + p.discovered + ' tabs scanned, ' +
      changed + ' field' + (changed === 1 ? '' : 's') + ' changed (' + p.totals.filled + ' filled, ' + p.totals.replaced + ' replaced)';
    if (p.totals.unchanged) text += ', ' + p.totals.unchanged + ' already correct';
    text += '.';
    if (p.totals.smart) text += ' ' + p.totals.smart + ' matched by similar field names (check with Diagnose).';
    if (p.totals.ambiguous) text += ' ' + p.totals.ambiguous + ' field' + (p.totals.ambiguous === 1 ? '' : 's') + ' matched several rules and ' + (p.totals.ambiguous === 1 ? 'was' : 'were') + ' left alone.';
    if (bad) text += ' ' + bad + ' tab' + (bad === 1 ? '' : 's') + ' could not be processed.';
    if (p.clicks && (p.clicks.clicked || p.clicks.skipped)) text += ' Clicked the button on ' + p.clicks.clicked + ' tab' + (p.clicks.clicked === 1 ? '' : 's') + (p.clicks.skipped ? ', skipped ' + p.clicks.skipped + ' (see Report)' : '') + '.';
    if (p.totals.matched === 0 && p.ok > 0) return { kind: 'warn', text: text + ' No fields matched your rules. Check the field names against the form labels, placeholders or name attributes.' };
    return { kind: bad || p.totals.failed || p.totals.ambiguous ? 'warn' : 'ok', text };
  }

  async function fillAll(prefix) {
    if (state.busy) return;
    if (!state.rules.length) { setStatus('Add a rule first. There is nothing to fill yet.', 'warn'); return; }
    setBusy(true);
    el.problems.classList.add('hidden');
    setStatus((prefix || '') + 'Scanning open tabs…');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'DFA_FILL_ALL' });
      if (!res) throw new Error('The background worker did not respond. Reload the extension on chrome://extensions and try again.');
      if (!res.ok) { setStatus(res.error || 'Fill failed.', res.busy ? 'warn' : 'err'); return; }
      renderProgress(res.report);
      renderProblems(res.report);
      const s = summarise(res.report);
      setStatus((prefix || '') + s.text, s.kind);
    } catch (e) {
      setStatus('Error: ' + String(e && e.message || e), 'err');
    } finally {
      setBusy(false);
    }
  }

  /* ---------------- fill the field the cursor is in ---------------- */

  const FOCUS_BLOCKED = {
    sensitive: 'That looks like a payment or security field, which is never filled.',
    readonly: 'That field is read-only, so it cannot be filled.',
    disabled: 'That field is disabled, so it cannot be filled.',
    'type-password': 'Password fields are never filled.',
    'type-file': 'File upload fields are never filled.',
  };

  async function fillFocused(ruleId) {
    if (state.busy) return;
    try {
      const tab = await activeTab();
      if (!tab) throw new Error('No active tab found.');
      const res = await chrome.runtime.sendMessage({ type: 'DFA_FILL_FOCUSED', tabId: tab.id, ruleId, remember: $('rememberField').checked });
      if (!res) throw new Error('The background worker did not respond. Reload the extension on chrome://extensions and try again.');
      if (!res.ok) { setStatus(res.error || 'Could not fill the field.', 'err'); return; }
      const r = res.result;
      if (r.ok) {
        const name = r.label && !/^Unlabelled/.test(r.label) ? '"' + r.label + '"' : 'the focused field';
        setStatus((r.status === 'unchanged' ? 'Already had this value: ' : 'Filled ') + name + ' with "' + res.ruleName + '".' +
          (res.remembered ? ' Remembered for ' + r.host + ': it will be filled automatically from now on.' : ''), 'ok');
      } else if (r.code === 'no-focus') {
        setStatus('No field has the cursor. Click inside the field on the page first' + (state.fieldShortcut ? ', or press ' + state.fieldShortcut + ' right there.' : '.'), 'warn');
      } else if (r.code === 'blocked') {
        setStatus(FOCUS_BLOCKED[r.blocked] || 'That field is protected and is never filled.', 'warn');
      } else {
        setStatus('The website did not accept the value for that field' + (r.reason ? ' (' + r.reason + ')' : '') + '.', 'err');
      }
      refreshForgetButton();
    } catch (e) {
      setStatus('Could not fill the field: ' + String(e && e.message || e), 'err');
    }
  }

  async function refreshForgetButton() {
    try {
      const map = await S.getFieldMap();
      const n = Object.values(map).reduce((a, l) => a + l.length, 0);
      $('forgetFields').textContent = 'Forget ' + n + ' remembered field' + (n === 1 ? '' : 's');
      $('forgetFields').classList.toggle('hidden', n === 0);
      state.rememberedCount = n;
      renderRemembered(map);
    } catch (e) { /* ignore */ }
  }

  /** Fields you assigned by hand on the current site: what they fill with, and a way to forget one. */
  function renderRemembered(map) {
    const host = state.activeDomain;
    const list = host ? S.mapForHosts(map, [host]) : [];
    const ul = $('memList');
    ul.textContent = '';
    $('memWrap').classList.toggle('hidden', !list.length);
    if (!list.length) return;
    $('memHead').textContent = 'Remembered on ' + host + ' (' + list.length + ')';
    list.slice().reverse().forEach((m) => {
      const r = state.rules.find((x) => x.id === m.ruleId);
      const li = mk('li');
      const txt = mk('span', 'mem-txt');
      txt.append(mk('b', '', m.label && !/^Unlabelled/.test(m.label) ? m.label : 'Field without a name'), mk('span', 'mem-arrow', '→'), document.createTextNode(r ? ruleName(r) : 'deleted rule'));
      if (String(m.scope || '').startsWith('*.')) txt.append(mk('span', 'mem-scope', 'all ' + m.scope));
      txt.title = txt.textContent;
      const b = mk('button', 'link danger', 'Forget'); b.type = 'button';
      b.setAttribute('aria-label', 'Forget this remembered field');
      b.addEventListener('click', async () => { await S.removeFieldMapping(m.scope || host, m.key); refreshForgetButton(); setStatus('Forgot that field. It will not fill by itself any more.', 'ok'); });
      li.append(txt, b);
      ul.appendChild(li);
    });
  }

  /* ---------------- after filling: click a remembered button ---------------- */

  async function renderButtons() {
    let map = {};
    try { map = await S.getButtons(); } catch (e) { /* ignore */ }
    state.buttons = map;
    paintAfterFill();
    const ul = $('btnList');
    ul.textContent = '';
    Object.keys(map).sort().forEach((k) => {
      const b = map[k];
      const li = mk('li');
      const txt = mk('span', 'mem-txt');
      txt.append(mk('span', 'mem-btn', (b.sig && b.sig.label) || 'Button'), mk('span', 'mem-arrow', 'on'), document.createTextNode(k.startsWith('*.') ? 'every ' + k + ' site' : k));
      txt.title = txt.textContent;
      const f = mk('button', 'link danger', 'Forget'); f.type = 'button';
      f.setAttribute('aria-label', 'Forget this button');
      f.addEventListener('click', async () => { await S.removeButton(k); renderButtons(); setStatus('Forgot that button. Nothing is clicked there any more.', 'ok'); });
      li.append(txt, f);
      ul.appendChild(li);
    });
  }
  /** What the main button will do next is written on the button itself, so a press never comes as a surprise. */
  function paintAfterFill() {
    const on = $('autoClick').checked;
    const names = S.parseButtonNames($('buttonNames').value).map((x) => x.label);
    const taught = Object.values(state.buttons || {}).map((b) => b.sig && b.sig.label).filter(Boolean);
    const all = [...new Set(names.concat(taught))];
    $('btnCount').textContent = String(names.length + taught.length);
    $('autoClickLabel').textContent = on ? 'On' : 'Off';
    $('fillThen').textContent = on && all.length ? 'then press ' + all.slice(0, 3).join(' or ') + (all.length > 3 ? ' or ' + (all.length - 3) + ' more' : '') : '';
  }

  const SCAN_STATE = { disabled: 'Greyed out', pressed: 'Already pressed', ambiguous: 'Several alike', asleep: 'Asleep, checked when pressed', sleeping: 'Unloaded by Chrome', blocked: 'Cannot be read', 'not-found': 'No match' };
  function scanSigs() {
    const taught = Object.values(state.buttons || {}).map((b) => b.sig).filter(Boolean);
    return taught.concat(S.parseButtonNames($('buttonNames').value));
  }
  async function scanTabs() {
    const sigs = scanSigs(), list = $('scanList'), note = $('scanNote');
    list.textContent = ''; $('pressBtn').classList.add('hidden');
    if (!sigs.length) { note.textContent = 'Add a button name above, or pick a button on the page first.'; return; }
    note.textContent = 'Checking your open tabs…';
    $('scanBtn').disabled = true;
    let res = null;
    try { res = await chrome.runtime.sendMessage({ type: 'DFA_SCAN_BUTTONS', sigs }); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    $('scanBtn').disabled = false;
    if (!res || !res.ok) { note.textContent = 'Could not check the tabs' + (res && res.error ? ': ' + res.error : '') + '.'; return; }
    state.scanSigs = sigs;   // press exactly what was checked, even if the list is edited meanwhile
    const can = (t) => t.state === 'ready' || t.state === 'asleep';
    const ready = res.tabs.filter(can).length, n0 = res.tabs.length;
    note.textContent = !n0 ? 'No websites are open.' : ready ? 'Ready on ' + ready + ' of ' + n0 + ' open tabs. Untick any you want to leave alone.' : 'Nothing to press on your ' + n0 + ' open tab' + (n0 === 1 ? '' : 's') + ' right now.';
    const paint = () => {
      const n = list.querySelectorAll('input:checked').length;
      $('pressBtn').textContent = 'Press on ' + n + ' tab' + (n === 1 ? '' : 's');
      $('pressBtn').disabled = !n;
      $('pressBtn').classList.toggle('hidden', !ready);
    };
    res.tabs.sort((a, b) => can(b) - can(a)).forEach((t) => {
      const ok = can(t);
      const li = mk('li', ok ? '' : 'off'), lab = mk('label'), box = mk('input');
      box.type = 'checkbox'; box.checked = ok; box.disabled = !ok; box.dataset.tab = t.tabId;
      box.addEventListener('change', paint);
      lab.title = t.title || t.host;
      lab.append(box, mk('span', '', t.host), mk('span', 'what', t.state === 'ready' ? t.label : SCAN_STATE[t.state] || ''));
      li.appendChild(lab); list.appendChild(li);
    });
    paint();
    if ($('scanCard').scrollIntoView) $('scanCard').scrollIntoView({ block: 'nearest' });
  }
  async function pressTabs() {
    if (state.busy) return;
    const tabIds = [...$('scanList').querySelectorAll('input:checked')].map((b) => Number(b.dataset.tab));
    if (!tabIds.length) return;
    setBusy(true); $('pressBtn').disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'DFA_PRESS_BUTTONS', sigs: state.scanSigs, tabIds });
      if (!res || !res.ok) { setStatus((res && res.error) || 'The extension did not respond.', 'err'); $('pressBtn').disabled = false; return; }
      const miss = res.results.filter((r) => !r.clicked);
      setStatus('Pressed on ' + res.clicked + ' of ' + res.total + ' tab' + (res.total === 1 ? '' : 's') + '.' + (miss.length ? ' Not pressed: ' + miss[0].why + '.' : ''), miss.length ? 'warn' : 'ok');
      await scanTabs();
    } catch (e) { setStatus('Error: ' + String(e && e.message || e), 'err'); } finally { setBusy(false); }
  }

  async function startTeachButton() {
    const tab = await activeTab();
    let res = null;
    try { res = await chrome.runtime.sendMessage({ type: 'DFA_TEACH_BUTTON', tabId: tab && tab.id }); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    if (res && res.ok) {
      if (VIEW === 'popup') window.close();
      else setStatus('Now click the button on the page. Esc cancels.', 'ok');
    } else setStatus('Could not start: ' + ((res && res.error) || 'open the form page first') + '.', 'err');
  }
  function wireAfterFill(settings) {
    $('autoClick').checked = settings.autoClick !== false;
    $('clickDelay').value = String(settings.clickDelaySec == null ? 3 : settings.clickDelaySec);
    $('buttonNames').value = settings.buttonNames || '';
    // saved on every keystroke: the popup can close at any moment
    $('buttonNames').addEventListener('input', () => { S.setSettings({ buttonNames: $('buttonNames').value }).catch(() => {}); paintAfterFill(); });
    $('autoClick').addEventListener('change', async () => {
      paintAfterFill();
      await S.setSettings({ autoClick: $('autoClick').checked });
      setStatus($('autoClick').checked ? 'After filling all open tabs, your buttons are pressed.' : 'Buttons are no longer clicked after filling.', 'ok');
    });
    $('clickDelay').addEventListener('change', async () => {
      const n = Math.max(0, Math.min(60, Math.round(Number($('clickDelay').value) || 0)));
      $('clickDelay').value = String(n);
      await S.setSettings({ clickDelaySec: n });
    });
    $('teachBtn').addEventListener('click', startTeachButton);
    $('scanBtn').addEventListener('click', scanTabs);
    $('pressBtn').addEventListener('click', pressTabs);
    renderButtons();
  }

  /* ---------------- diagnostics ---------------- */

  /** Draw the plain-English report (no selectors/ids: those go to the console). */
  function renderReport(model) {
    const view = $('diagView');
    view.textContent = '';

    view.appendChild(mk('div', 'dg-host', 'Website: ' + model.host));
    const sum = mk('div', 'dg-summary');
    [['Detected', model.counts.total, ''], ['Filled', model.counts.filled, 'green'],
      ['Need attention', model.counts.attention, 'yellow'], ['Skipped', model.counts.skipped, 'grey']].forEach(([l, n, c]) => {
      const d = mk('div', c); d.append(mk('b', '', String(n)), mk('span', '', l)); sum.appendChild(d);
    });
    view.appendChild(sum);
    if (!model.counts.total) { view.appendChild(mk('div', 'dg-empty', 'No fillable fields were found on this tab. If the form is still loading, wait a moment and try again.')); return; }
    if (model.noRules) view.appendChild(mk('div', 'dg-empty', 'No saved rules apply to this website yet, so nothing can be filled.'));

    ['filled', 'attention', 'skipped'].forEach((g) => {
      const list = model.groups[g];
      if (!list.length) return;
      view.appendChild(mk('div', 'dg-group', DFA.diag.GROUP_TITLE[g] + ' (' + list.length + ')'));
      const ul = mk('ul', 'dg-list');
      list.forEach((i) => {
        const li = mk('li', 'dg-item ' + i.color);
        const t = mk('div', 'dg-title');
        const name = mk('span', 'dg-name', i.label); name.title = i.label;
        t.appendChild(name);
        // A field with a real name and no rule: one click puts that name into the editor.
        if (i.outcome === 'nomatch' && !/^Unlabelled/.test(i.label)) {
          const add = mk('button', 'dg-add'); add.type = 'button';
          add.dataset.label = i.label;
          add.setAttribute('aria-label', 'Add a rule for ' + i.label);
          add.append(icon('M8 3.5v9M3.5 8h9'), document.createTextNode('Add rule'));
          t.appendChild(add);
        }
        t.appendChild(mk('span', 'dg-status', i.status));
        li.appendChild(t);
        const line = (k, v) => { if (!v) return; const d = mk('div', 'dg-line'); d.append(mk('b', '', k + ': '), document.createTextNode(v)); li.appendChild(d); };
        line('Applied rule', i.rule); line('Matching method', i.method); line('Explanation', i.explanation);
        line('Reason', i.reason); line('Suggested action', i.action);
        ul.appendChild(li);
      });
      view.appendChild(ul);
    });
  }

  async function diagnose() {
    try {
      const tab = await activeTab();
      if (!tab) throw new Error('No active tab found.');
      const res = await chrome.runtime.sendMessage({ type: 'DFA_DIAGNOSE', tabId: tab.id });
      if (!res || !res.ok) throw new Error((res && res.error) || 'No response from the background worker.');
      const model = DFA.diag.buildReport(res.report.host, res.report.frames);
      renderReport(model);
      $('diagText').textContent = DFA.diag.toText(model);
      try { console.log('[Dynamic Form Assistant] technical report', res.report); } catch (e) { /* ignore */ }
      $('diag').classList.remove('hidden');
      setStatus('Report ready for ' + model.host + '.', 'ok');
    } catch (e) {
      setStatus('Diagnose failed: ' + String(e && e.message || e), 'err');
    }
  }

  /* ---------------- draft (so a closed popup does not lose typing) ---------------- */

  function persistDraft() {
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(() => {
      if (state.editingId) return;
      S.setDraft({ nameText: el.fieldName.value, value: el.fieldValue.value, scope: currentScope(), domain: el.domain.value }).catch(() => {});
    }, 250);
  }

  /* ---------------- init ---------------- */

  async function detectActiveDomain() {
    try {
      const tab = await activeTab();
      state.activeDomain = tab && /^https?:/i.test(tab.url || '') ? S.normalizeDomain(new URL(tab.url).hostname) : '';
      if (tab && tab.windowId != null) state.windowId = tab.windowId;
      if (typeof refreshForgetButton === 'function' && $('memList')) refreshForgetButton();
    } catch (e) { /* ignore */ }
  }

  async function showTabCount() {
    try {
      const tabs = await chrome.tabs.query({});
      el.stTabs.textContent = tabs.filter((t) => /^https?:/i.test(t.url || '')).length;
    } catch (e) { /* ignore */ }
  }

  async function init() {
    wireTabs();
    await detectActiveDomain();
    const settings = await S.getSettings();
    el.autoToggle.checked = !!settings.autoFill;
    wireAfterFill(settings);
    $('rememberField').checked = settings.rememberField !== false;
    paintView(settings.viewMode || 'popup');
    await showShortcuts();
    await reloadRules();
    wireWorkspaces();
    await reloadWorkspaces();
    if (WANTS_EXPORT) {
      showTab('workspaces');
      $('wsCard').scrollIntoView({ block: 'start' });
      exportWorkspace(WANTS_EXPORT);
    }
    if (WANTS_IMPORT) {
      showTab('workspaces');
      $('wsCard').scrollIntoView({ block: 'start' });
      $('wsCard').classList.add('flash-ws');
      setStatus('Click Import file and pick the .form-workspace.json file (exports go to Downloads › ' + EXPORT_FOLDER + '), or drop the file on this page.', 'ok');
      $('wsImport').focus();
    }
    showTabCount();
    openEditor(false);

    const draft = await S.getDraft().catch(() => null);
    if (draft) {
      el.fieldName.value = draft.nameText || ''; el.fieldValue.value = draft.value || '';
      el.domain.value = draft.domain || '';
      setScope(draft.scope === 'site' ? 'site' : 'global');
      renderAliasPreview();
      if (el.fieldName.value.trim() || el.fieldValue.value.trim()) openEditor(true);
    }

    document.querySelectorAll('.view-btn').forEach((b) => b.addEventListener('click', () => chooseView(b.dataset.view)));
    el.autoToggle.addEventListener('change', async () => {
      await S.setSettings({ autoFill: el.autoToggle.checked });
      setStatus(el.autoToggle.checked ? 'Auto-fill on: empty matching fields are filled automatically.' : 'Auto-fill off. Only the bulk button fills fields.', 'ok');
    });
    $('rememberField').addEventListener('change', () => S.setSettings({ rememberField: $('rememberField').checked }).catch(() => {}));
    el.addFill.addEventListener('click', () => saveRule(true));
    el.saveOnly.addEventListener('click', () => saveRule(false));
    el.fillAll.addEventListener('click', () => fillAll(''));
    $('forgetFields').addEventListener('click', async () => {
      const n0 = state.rememberedCount || 0;
      const yes = await confirmDialog({
        title: 'Forget remembered fields?',
        body: 'The ' + (n0 === 1 ? 'field' : n0 + ' fields') + ' you assigned by hand will need to be picked again with the shortcut or Fill field.',
        ok: 'Forget',
      });
      if (!yes) return;
      const n = await S.clearFieldMap();
      await refreshForgetButton();
      setStatus(n + ' remembered field' + (n === 1 ? '' : 's') + ' forgotten.', 'ok');
    });
    refreshForgetButton();
    $('diagnose').addEventListener('click', diagnose);
    $('setKeys').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
    $('closeDiag').addEventListener('click', () => $('diag').classList.add('hidden'));
    $('diagView').addEventListener('click', (e) => {
      const add = e.target.closest('button.dg-add');
      if (add) startRuleFor(add.dataset.label);
    });
    $('copyDiag').addEventListener('click', () => { navigator.clipboard.writeText($('diagText').textContent).then(() => setStatus('Diagnostic report copied.', 'ok')).catch(() => setStatus('Select the report text and copy it manually.', 'warn')); });
    el.cancelEdit.addEventListener('click', () => { resetEditor(false); openEditor(false); });
    $('newRule').addEventListener('click', () => { openEditor(true); document.querySelector('main').scrollTop = 0; el.fieldName.focus(); });
    $('closeEditor').addEventListener('click', () => { openEditor(false); $('newRule').focus(); });
    el.scopeGlobal.addEventListener('change', () => { setScope('global'); persistDraft(); });
    el.scopeSite.addEventListener('change', () => { setScope('site'); persistDraft(); });
    [el.fieldName, el.fieldValue, el.domain].forEach((i) => i.addEventListener('input', persistDraft));
    el.fieldName.addEventListener('input', renderAliasPreview);
    renderAliasPreview();
    el.fieldValue.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveRule(true); } });
    el.fieldName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); el.fieldValue.focus(); } });

    el.ruleList.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      const li = e.target.closest('li.rule');
      if (!btn || !li) return;
      const act = btn.dataset.act;
      if (act === 'fillfocus') fillFocused(li.dataset.id);
      else if (act === 'edit') startEdit(li.dataset.id);
      else if (act === 'delete') deleteRule(li.dataset.id);
      else if (act === 'up') moveRule(li.dataset.id, -1);
      else if (act === 'down') moveRule(li.dataset.id, 1);
    });
    wireDrag();
    el.clearAll.addEventListener('click', async () => {
      if (!state.rules.length) return;
      const n0 = state.rules.length;
      const yes = await confirmDialog({
        title: 'Delete all ' + n0 + ' rule' + (n0 === 1 ? '' : 's') + '?',
        body: 'Every saved rule and remembered field is removed. This cannot be undone.',
        ok: 'Delete all',
      });
      if (!yes) return;
      const n = await S.clearRules();
      resetEditor(true);
      await reloadRules();
      setStatus(n + ' rule' + (n === 1 ? '' : 's') + ' deleted.', 'ok');
    });

    chrome.runtime.onMessage.addListener((msg) => { 
      if (msg && msg.type === 'DFA_PROGRESS') renderProgress(msg.progress);
      if (msg && msg.type === 'DFA_PRESS_PROGRESS' && msg.press.done < msg.press.total) setStatus('Pressing buttons… ' + msg.press.done + ' of ' + msg.press.total + ' tabs.');
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[S.KEYS.RULES]) reloadRules();
      if (changes[S.KEYS.FIELDMAP]) refreshForgetButton();
      if (changes[S.KEYS.BUTTONS]) renderButtons();
      if (changes[S.KEYS.WORKSPACES] || changes[S.KEYS.ACTIVE_WS]) reloadWorkspaces();
      if (changes[S.KEYS.SETTINGS]) {
        const s = Object.assign({}, S.DEFAULT_SETTINGS, changes[S.KEYS.SETTINGS].newValue || {});
        paintView(s.viewMode === 'window' ? 'overlay' : s.viewMode);
        el.autoToggle.checked = !!s.autoFill;
        $('autoClick').checked = s.autoClick !== false;
        if (document.activeElement !== $('buttonNames')) $('buttonNames').value = s.buttonNames || '';
        paintAfterFill();
        $('rememberField').checked = s.rememberField !== false;
      }
    });

    // The side panel and the pinned panel stay open while you switch tabs: keep "One site" pointing at the right site.
    if (VIEW !== 'popup' && chrome.tabs.onActivated) {
      chrome.tabs.onActivated.addListener(detectActiveDomain);
      chrome.tabs.onUpdated.addListener((id, info) => { if (info.url) detectActiveDomain(); });
      if (chrome.windows && chrome.windows.onFocusChanged) chrome.windows.onFocusChanged.addListener(detectActiveDomain);
    }

    // is a bulk job already running (popup re-opened mid-job)?
    try {
      const st = await chrome.runtime.sendMessage({ type: 'DFA_JOB_STATUS' });
      if (st && st.running) setStatus('A bulk fill is running in the background…');
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
