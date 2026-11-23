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
    return { ok: true, report };
  })();
  currentJob = job;
  try { return await job; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  finally { currentJob = null; }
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
          try { await DFA.storage.addFieldMapping(result.host, result.key, rule.id, result.label); remembered = true; } catch (e) { /* host not storable */ }
        }
        sendResponse({ ok: true, result, remembered, ruleName: rule.nameText });
      } catch (e) { sendResponse({ ok: false, error: String(e && e.message || e) }); }
    })();
    return true;
  }
  if (msg.type === 'DFA_OPEN_WINDOW') {
    openFloatingWindow().then((id) => sendResponse({ ok: true, id })).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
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

/** Active tab of the browser window the user is working in (never our own floating window). */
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
    const res = await send(found.pick.frameId, { type: 'DFA_PICKER' });
    if (!res) flashBadge('!', false);
    return;
  }
  send(0, { type: 'DFA_TOAST', code: found.blocked ? 'blocked' : 'no-focus', blocked: found.blocked });
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'fill-focused-field') { openPickerForFocusedField(); return; }
  if (command !== 'fill-all-open-tabs') return;
  const res = await runBulkFill();
  let text = '!';
  if (res.ok) { const t = res.report.totals; text = String(t.filled + t.replaced); }
  flashBadge(text, res.ok);
});

/* ---------------- how the toolbar icon opens the assistant ---------------- */
// popup  : Chrome's normal popup, closes when you click away.
// panel  : Chrome side panel, stays docked next to the page until you close it.
// window : a small floating window that stays open until you close or minimise it.

const WINDOW_KEY = 'dfa_window_id';

async function openFloatingWindow() {
  try {
    const { [WINDOW_KEY]: id } = await chrome.storage.session.get(WINDOW_KEY);
    if (id != null) {
      const w = await chrome.windows.get(id).catch(() => null);
      if (w) { await chrome.windows.update(id, { focused: true, state: 'normal' }); return id; }
    }
  } catch (e) { /* create a new one */ }
  const w = await chrome.windows.create({ url: 'popup.html?view=window', type: 'popup', width: 440, height: 760, focused: true });
  await chrome.storage.session.set({ [WINDOW_KEY]: w.id }).catch(() => {});
  return w.id;
}

async function applyViewMode(mode) {
  try {
    await chrome.action.setPopup({ popup: mode === 'popup' ? 'popup.html' : '' });
    if (chrome.sidePanel) {
      await chrome.sidePanel.setOptions({ path: 'popup.html?view=panel', enabled: true });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === 'panel' });
    }
  } catch (e) { /* older Chrome: popup keeps working */ }
}

async function syncViewMode() {
  const s = await DFA.storage.getSettings();
  await applyViewMode(s.viewMode);
  return s.viewMode;
}

// Only fires when there is no popup, i.e. in "window" mode (panel mode is handled by Chrome itself).
chrome.action.onClicked.addListener(async () => {
  const mode = await syncViewMode();
  if (mode === 'window') openFloatingWindow();
});

chrome.windows.onRemoved.addListener(async (id) => {
  try {
    const { [WINDOW_KEY]: wid } = await chrome.storage.session.get(WINDOW_KEY);
    if (wid === id) await chrome.storage.session.remove(WINDOW_KEY);
  } catch (e) { /* ignore */ }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[DFA.storage.KEYS.SETTINGS]) return;
  const next = changes[DFA.storage.KEYS.SETTINGS].newValue || {};
  const prev = changes[DFA.storage.KEYS.SETTINGS].oldValue || {};
  if (next.viewMode !== prev.viewMode) applyViewMode(next.viewMode || 'popup');
});

chrome.runtime.onStartup.addListener(() => { syncViewMode(); });

// After install/update, load the scanner into tabs that were already open so auto-fill works there too.
chrome.runtime.onInstalled.addListener(() => {
  syncViewMode();
  DFA.tabs.injectIntoOpenTabs().catch(() => {});
});
