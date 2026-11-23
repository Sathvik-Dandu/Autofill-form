/**
 * diagnostics.js — turns the engine's per-field outcome codes into the plain-English report shown in the popup.
 *
 * Pure functions, no DOM and no chrome.* access (so they are unit-testable). Technical detail (selectors,
 * ids, raw clues) is deliberately NOT part of this report; it goes to the browser console instead.
 *
 *   buildReport(host, frames) -> model { host, counts, groups:{filled,attention,skipped}, items, noRules }
 *   toText(model)             -> the same report as plain text (Copy Report)
 */
(function (root) {
  'use strict';

  const STATUS_TEXT = {
    filled: 'Successfully filled', nomatch: 'Not filled', ambiguous: 'Needs attention', ready: 'Not filled yet',
    attention: 'Not filled', failed: 'Failed', skipped: 'Skipped',
  };
  const COLOR = { filled: 'green', failed: 'red', skipped: 'grey', nomatch: 'yellow', ambiguous: 'yellow', ready: 'yellow', attention: 'yellow' };
  const GROUP = { filled: 'filled', skipped: 'skipped' };       // everything else needs attention
  const GROUP_TITLE = { filled: 'Successfully Filled', attention: 'Needs Attention', skipped: 'Skipped' };

  const REJECTED = 'The website did not accept the value. This can happen with rich-text editors or fields that format their own input.';
  const REJECTED_ACTION = 'Try typing the value by hand once, or check whether the website blocks pasted text.';
  const FILL_AGAIN = 'Use Fill / Replace All Open Tabs if you want to replace it.';

  /** reasonCode -> [reason, suggestedAction]. Functions receive the field item. */
  const REASONS = {
    'no-match': (f) => ['No sufficiently similar saved rule was found.',
      /^Unlabelled/.test(f.label)
        ? 'This field has no visible name. Click inside it on the page and press the fill-field shortcut (Alt+Shift+K by default), or press "Fill field" on a rule here. With "Remember" ticked it fills on its own next time.'
        : 'Add "' + f.label + '" as a new field name or alias in one of your rules.'],
    'no-rules': () => ['You have no saved rules that apply to this website.', 'Add a rule using the form at the top of the popup.'],
    ambiguous: (f) => ['Multiple saved rules match this field: ' + f.candidates.join(' / ') + '.', 'Resolve the matching rules before filling: edit or delete one of them, or make their field names more specific.'],
    'not-filled-yet': () => ['A rule matches this field, but it has not been filled yet.', 'Click Fill / Replace All Open Tabs, or switch Auto-fill on.'],
    'no-matching-option': (f) => ['The dropdown has no option that matches your saved value' + (f.detail ? ' ("' + f.detail + '")' : '') + '.', 'Change the rule value to one of the dropdown options.'],
    'value-not-numeric': () => ['This field only accepts numbers, but your saved value is not a number.', 'Use a numeric value in the rule.'],
    'field-rejected-value': () => [REJECTED, REJECTED_ACTION],
    'select-rejected-value': () => [REJECTED, REJECTED_ACTION],
    'editor-reverted-value': () => [REJECTED, REJECTED_ACTION],
    readonly: () => ['This field is read-only and cannot be edited.', ''],
    disabled: () => ['This field is disabled and cannot be edited.', ''],
    'type-password': () => ['Password fields are never filled.', ''],
    'type-file': () => ['File upload fields are never filled.', ''],
    'multiple-select': () => ['Multi-select lists are not filled.', ''],
    sensitive: () => ['This looks like a payment or security field, so it is never filled.', ''],
    'has-content': () => ['This field already contains text, so it was left as it is.', FILL_AGAIN],
    focused: () => ['You are typing in this field right now, so it was left alone.', ''],
    'user-cleared': () => ['You cleared this field after it was filled, so it stays empty.', 'Use Fill / Replace All Open Tabs to fill it again.'],
    'fuzzy-auto': () => ['This field matched only by a similar name, so automatic filling did not use it.', 'Use Fill / Replace All Open Tabs to apply it, or add this field name to your rule.'],
  };

  function reasonFor(f) {
    if (f.outcome === 'filled') return ['', ''];
    const fn = REASONS[f.reasonCode];
    if (fn) return fn(f);
    if (f.outcome === 'failed') return [REJECTED, REJECTED_ACTION];
    return ['This field cannot be filled automatically.', ''];
  }

  /** Build the display model from the per-frame diagnostic data returned by the background worker. */
  function buildReport(host, frames) {
    const items = [];
    let noRules = true;
    (frames || []).forEach((fr) => {
      if (fr.rules) noRules = false;
      (fr.fields || []).forEach((f) => {
        if (f.hide) return;
        const [reason, action] = reasonFor(f);
        items.push({
          label: f.label || 'Unlabelled field',
          outcome: f.outcome,
          status: STATUS_TEXT[f.outcome] || 'Skipped',
          color: COLOR[f.outcome] || 'grey',
          group: GROUP[f.outcome] || 'attention',
          reason, action,
          rule: f.term || '', method: f.methodLabel || '', explanation: f.explanation || '',
        });
      });
    });
    const groups = { filled: [], attention: [], skipped: [] };
    items.forEach((i) => groups[i.group].push(i));
    // Within "Needs attention", problems that actually failed come first.
    groups.attention.sort((a, b) => (b.color === 'red') - (a.color === 'red'));
    const counts = { total: items.length, filled: groups.filled.length, attention: groups.attention.length, skipped: groups.skipped.length };
    return { host: host || '', counts, groups, items, noRules };
  }

  /** The report as plain text, in the same wording as the popup. */
  function toText(model) {
    const L = [];
    L.push('Website: ' + model.host, '', 'Fill Summary', '',
      '- Total fields detected: ' + model.counts.total,
      '- Successfully filled: ' + model.counts.filled,
      '- Fields requiring attention: ' + model.counts.attention,
      '- Fields skipped: ' + model.counts.skipped, '', 'Field Details');
    let n = 0;
    ['filled', 'attention', 'skipped'].forEach((g) => {
      if (!model.groups[g].length) return;
      L.push('', GROUP_TITLE[g] + ' (' + model.groups[g].length + ')');
      model.groups[g].forEach((i) => {
        L.push('', (++n) + '. ' + i.label, '   Status: ' + i.status);
        if (i.rule) L.push('   Applied rule: ' + i.rule);
        if (i.method) L.push('   Matching method: ' + i.method);
        if (i.explanation) L.push('   Explanation: ' + i.explanation);
        if (i.reason) L.push('   Reason: ' + i.reason);
        if (i.action) L.push('   Suggested action: ' + i.action);
      });
    });
    return L.join('\n');
  }

  const api = { buildReport, toText, reasonFor, GROUP_TITLE, STATUS_TEXT };
  root.DFA = root.DFA || {};
  root.DFA.diag = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
