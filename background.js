/**
 * background.js — MV3 service worker. Coordinates the "fill all open tabs" job.
 * The popup only sends a message; the work (and its progress) lives here so it survives the popup closing.
 */
importScripts('storage.js', 'tabManager.js');

let currentJob = null; // guards against overlapping bulk runs (e.g. repeated clicks)

function broadcast(progress) {
  try { chrome.runtime.sendMessage({ type: 'DFA_PROGRESS', progress }).catch(() => {}); } catch (e) { /* popup closed */ }
}

async function runBulkFill() {
  if (currentJob) return { ok: false, busy: true, error: 'A fill is already running. Wait for it to finish.' };
  const job = (async () => {
    const rules = await DFA.storage.getRules();
    if (!rules.length) return { ok: false, error: 'No rules saved yet. Add a rule first.' };
    const fieldmap = await DFA.storage.getFieldMap();
    const report = await DFA.tabs.fillAllTabs({ rules, fieldmap, mode: 'replace', concurrency: 4, onProgress: broadcast });
    const s = await DFA.storage.getSettings();
    if (s.autoClick !== false) {
      const buttons = await DFA.storage.getButtons();
      const delay = Math.max(0, Math.min(60, Number(s.clickDelaySec) || 0));
      await DFA.tabs.clickAfterFill(report, { buttons, names: DFA.storage.parseButtonNames(s.buttonNames), delayMs: delay * 1000, onProgress: broadcast });
    }
    return { ok: true, report };
  })();
  currentJob = job;
  try { return await job; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  finally { currentJob = null; }
}

const cleanSigs = (l) => (Array.isArray(l) ? l : []).filter((s) => s && (s.text || s.aria || s.id)).slice(0, 30);

/** Press a button on chosen tabs. Runs here so it finishes even if the popup closes or the first page navigates away. */
async function runPress(msg, fromTab) {
  if (currentJob) return { ok: false, busy: true, error: 'Another run is still going. Wait for it to finish.' };
  const job = (async () => {
    const s = await DFA.storage.getSettings();
    // the page the button was picked on goes last: pressing it may load a new page
    const ids = [...new Set((msg.tabIds || []).filter(Number.isInteger))].sort((a, b) => (a === fromTab) - (b === fromTab));
    const delay = Math.max(0, Math.min(60, Number(s.clickDelaySec) || 0));
    const res = await DFA.tabs.pressButtons({ sigs: cleanSigs(msg.sigs), tabIds: ids, delayMs: delay * 1000,
      onProgress: (press) => { try { chrome.runtime.sendMessage({ type: 'DFA_PRESS_PROGRESS', press }).catch(() => {}); } catch (e) { /* popup closed */ } } });
    flashBadge(String(res.clicked), res.clicked === res.total);
    return Object.assign({ ok: true }, res);
  })();
  currentJob = job;
  try { return await job; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } finally { currentJob = null; }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'DFA_FILL_ALL') {
    runBulkFill().then(sendResponse);
    return true; // async response
  }
  if (msg.type === 'DFA_DIAGNOSE') {
    (async () => {
      try { sendResponse({ ok: true, report: await DFA.tabs.diagnoseTab(msg.tabId, await DFA.storage.getRules(), await DFA.storage.getFieldMap()) }); }
      catch (e) { sendResponse({ ok: false, error: String(e && e.message || e) }); }
    })();
    return true;
  }
  if (msg.type === 'DFA_FILL_FOCUSED') {
    (async () => {
      try {
        const rule = (await DFA.storage.getRules()).find((r) => r.id === msg.ruleId);
        if (!rule) { sendResponse({ ok: false, error: 'That rule no longer exists.' }); return; }
        const result = await DFA.tabs.fillFocused(msg.tabId, rule);
        let remembered = false;
        if (result.ok && msg.remember && result.key) {
          const s = await DFA.storage.getSettings();
          try { await DFA.storage.addFieldMapping(result.host, result.key, rule.id, result.label, { family: !!s.rememberAcross, loose: result.loose }); remembered = true; } catch (e) { /* host not storable */ }
        }
        sendResponse({ ok: true, result, remembered, ruleName: rule.nameText });
      } catch (e) { sendResponse({ ok: false, error: String(e && e.message || e) }); }
    })();
    return true;
  }
  if (msg.type === 'DFA_OVERLAY_SHOW') {
    showOverlay(msg.tabId).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg.type === 'DFA_SCAN_BUTTONS') {
    DFA.tabs.scanButtons(cleanSigs(msg.sigs), sender && sender.tab && sender.tab.id)
      .then((tabs) => sendResponse({ ok: true, tabs })).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg.type === 'DFA_PRESS_BUTTONS') {
    runPress(msg, sender && sender.tab && sender.tab.id).then(sendResponse);
    return true;
  }
  if (msg.type === 'DFA_TEACH_BUTTON') {
    teachButtonOn(msg.tabId).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }
  if (msg.type === 'DFA_JOB_STATUS') {
    sendResponse({ running: !!currentJob });
    return false;
  }
  return false;
});

/* ---------------- keyboard shortcuts ---------------- */

async function flashBadge(text, ok) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: ok ? '#2f7d4f' : '#c8372d' });
    await chrome.action.setBadgeText({ text });
    setTimeout(() => chrome.action.setBadgeText({ text: '' }), 4000);
  } catch (e) { /* ignore */ }
}

/** Active tab of the browser window the user is working in. */
async function workingTab() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (tab) return tab;
  } catch (e) { /* fall through */ }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

/** Fill-field shortcut: open the rule picker next to the field that has the cursor. */
async function openPickerForFocusedField() {
  const tab = await workingTab();
  if (!tab || tab.id == null) return;
  let found;
  try { found = await DFA.tabs.findFocusedFrame(tab.id); }
  catch (e) { flashBadge('!', false); return; }        // chrome:// page, web store, etc.
  const send = (frameId, msg) => chrome.tabs.sendMessage(tab.id, msg, { frameId }).catch(() => null);
  if (found.pick) {
    let res = await send(found.pick.frameId, { type: 'DFA_PICKER' });
    if (!res) {
      // the page kept a script from before an extension update: load a fresh one into that frame and try again
      try { await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [found.pick.frameId] }, files: DFA.tabs.CONTENT_FILES }); } catch (e) { /* ignore */ }
      res = await send(found.pick.frameId, { type: 'DFA_PICKER' });
    }
    if (!res) flashBadge('!', false);
    return;
  }
  send(0, { type: 'DFA_TOAST', code: found.blocked ? 'blocked' : 'no-focus', blocked: found.blocked });
}

/** Button shortcut / "Choose button": start teach mode in the top frame of the tab. */
async function teachButtonOn(tabId) {
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : await workingTab();
  if (!tab || !DFA.tabs.isHttp(tab.url) || DFA.tabs.isProtectedUrl(tab.url)) return { ok: false, error: 'Chrome does not allow extensions on this page' };
  const send = () => chrome.tabs.sendMessage(tab.id, { type: 'DFA_TEACH_BUTTON' }, { frameId: 0 }).catch(() => null);
  let res = await send();
  if (!res) {
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: DFA.tabs.CONTENT_FILES }); } catch (e) { return { ok: false, error: 'this page cannot be scripted' }; }
    res = await send();
  }
  return res || { ok: false, error: 'the page did not respond' };
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'fill-focused-field') { openPickerForFocusedField(); return; }
  if (command === 'teach-button') { teachButtonOn().then((r) => { if (!r.ok) flashBadge('!', false); }); return; }
  if (command !== 'fill-all-open-tabs') return;
  const res = await runBulkFill();
  let text = '!';
  if (res.ok) { const t = res.report.totals; text = String(t.filled + t.replaced); }
  flashBadge(text, res.ok);
});

/* ---------------- how the toolbar icon opens the assistant ---------------- */
// popup   : Chrome's normal popup, closes when you click away.
// panel   : Chrome side panel, stays docked next to the page until you close it.
// overlay : the popup, kept open. Chrome always closes its own popup on the first click elsewhere, so the same
//           popup is drawn on the page instead, on every tab, until you minimise or close it.

let cachedMode = 'popup';

/** Show the pinned panel. Its open/minimised state is shared through storage, so every tab follows. */
async function showOverlay(tabId) {
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : await workingTab();
  if (!tab || !DFA.tabs.isHttp(tab.url) || DFA.tabs.isProtectedUrl(tab.url)) return { ok: false, error: 'Chrome does not allow extensions on this page' };
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (() => { const l = globalThis.__DFA_LOADED__; return !!l && (typeof l !== 'object' || l.alive()); }) });
    if (!r || !r.result) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: DFA.tabs.CONTENT_FILES });
  } catch (e) { return { ok: false, error: 'this page cannot be scripted' }; }
  const K = DFA.storage.KEYS.OVERLAY;
  const cur = (await chrome.storage.local.get(K))[K] || {};
  await chrome.storage.local.set({ [K]: Object.assign({}, cur, { open: true, minimized: false, at: Date.now() }) });
  return { ok: true };
}

async function hideOverlay() {
  const K = DFA.storage.KEYS.OVERLAY;
  const cur = (await chrome.storage.local.get(K))[K];
  if (cur && cur.open) await chrome.storage.local.set({ [K]: Object.assign({}, cur, { open: false }) });
}

async function applyViewMode(mode) {
  cachedMode = mode;
  try {
    await chrome.action.setPopup({ popup: mode === 'popup' ? 'popup.html' : '' });
    if (chrome.sidePanel) {
      await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === 'panel' });
    }
  } catch (e) { /* older Chrome: popup keeps working */ }
  if (mode !== 'overlay') hideOverlay().catch(() => {});
}

async function syncViewMode() {
  const s = await DFA.storage.getSettings();
  await applyViewMode(s.viewMode);
  return s.viewMode;
}

/** Chrome's own pages allow nothing on top of them, so there the icon opens the normal popup (never the side panel). */
async function openPlainPopup(tab) {
  try {
    await chrome.action.setPopup({ popup: 'popup.html' });
    await chrome.action.openPopup({ windowId: tab.windowId });
  } catch (e) {   // Chrome before 127
    chrome.windows.create({ url: 'popup.html?view=window', type: 'popup', width: 436, height: 640 }).catch(() => {});
  } finally { if (cachedMode !== 'popup') chrome.action.setPopup({ popup: '' }).catch(() => {}); }
}

// Only fires when there is no popup, i.e. in pinned mode (panel mode is handled by Chrome itself).
chrome.action.onClicked.addListener(async (tab) => {
  const web = tab && DFA.tabs.isHttp(tab.url) && !DFA.tabs.isProtectedUrl(tab.url);
  const mode = await syncViewMode();
  if (mode !== 'overlay') return;
  if (web && (await showOverlay(tab.id)).ok) return;
  await openPlainPopup(tab);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[DFA.storage.KEYS.SETTINGS]) return;
  const next = changes[DFA.storage.KEYS.SETTINGS].newValue || {};
  const prev = changes[DFA.storage.KEYS.SETTINGS].oldValue || {};
  if (next.viewMode !== prev.viewMode) syncViewMode();
});

chrome.runtime.onStartup.addListener(() => { syncViewMode(); });

// After install/update, load the scanner into tabs that were already open so auto-fill works there too.
chrome.runtime.onInstalled.addListener(() => {
  syncViewMode();
  DFA.tabs.injectIntoOpenTabs().catch(() => {});
});
