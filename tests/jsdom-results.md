## Automated tests (jsdom + simulated chrome.* APIs)

**106 passed, 0 failed, 106 total**

### Unit – matching & helpers

| ID | Test | Result |
|---|---|---|
| U01 | Text normalisation (case, punctuation, camelCase, e-mail) | ✅ PASS |
| U02 | Rule terms: comma list parsed, trimmed, de-duplicated | ✅ PASS |
| U03 | Conservative matching: exact + qualifier only; look-alikes rejected | ✅ PASS |
| U04 | Priority: website-specific beats global; equally suitable different rules are ambiguous | ✅ PASS |
| U05 | Select option matching: value, then visible text; never arbitrary | ✅ PASS |
| U06 | Domain normalisation, subdomain matching, validation | ✅ PASS |

### Storage – rule management

| ID | Test | Result |
|---|---|---|
| S01 | Add rule persists; identical rule is updated, not duplicated | ✅ PASS |
| S02 | Repeated rapid clicks (20 parallel saves) create exactly one rule | ✅ PASS |
| S03 | Editing by id updates in place (no duplicate, same id) | ✅ PASS |
| S04 | Editing a rule into another existing rule merges (no duplicate) | ✅ PASS |
| S05 | Global and website-specific rules coexist; delete and clear-all work | ✅ PASS |
| S06 | Persistence after "browser restart" (storage serialised to disk and reloaded) | ✅ PASS |
| S07 | Empty values / empty names are rejected (no accidental wipe rules) | ✅ PASS |

### Engine – local test pages (replace mode)

| ID | Test | Result |
|---|---|---|
| E01 | Page 01 standard labels: all 5 fields filled, one input+change event each, nothing submitted | ✅ PASS |
| E02 | Page 02 different labels (Organization, Web Address, Contact Email, Overview, Telephone, E-mail Address) | ✅ PASS |
| E03 | Page 03 placeholder-only fields matched; unknown placeholder skipped | ✅ PASS |
| E04a | Page 04 existing text is REPLACED entirely (not appended) on explicit run | ✅ PASS |
| E04b | Page 04 background auto-detection never overwrites existing content (fills only the empty field) | ✅ PASS |
| E05a | Page 05 dynamically inserted form is auto-filled once (no repeat events / loops) | ✅ PASS |
| E05b | SPA route change (whole view re-rendered) is detected and filled | ✅ PASS |
| E06a | Page 06 React-style controlled inputs: framework state updates (native setter + events) | ✅ PASS |
| E06b | Control experiment: naive el.value = x is IGNORED by the React emulation (proves the test is meaningful) | ✅ PASS |
| E07 | Page 07 selects: match by text and by value; no match -> untouched; existing choice replaced | ✅ PASS |
| E08 | Page 08 unmatched / look-alike fields stay untouched ("Company Address", "Facebook URL", "Curl command"…) | ✅ PASS |
| E09 | Page 09 multiple forms + table layout: each form handled, search box untouched | ✅ PASS |
| E10 | Page 10 protected fields are NEVER modified (password/file/hidden/checkbox/radio/buttons/disabled/readonly/hidden-by-CSS) | ✅ PASS |
| E11 | Page 12 contenteditable: labelled editor filled, unknown editor untouched, old text replaced; auto only fills empty | ✅ PASS |
| E12 | Repeated bulk-fill clicks are idempotent: 2nd/3rd run change nothing and fire no new events | ✅ PASS |
| E13 | Page-level priority: website-specific rule overrides global for the same field | ✅ PASS |
| E14 | Multiline: textarea keeps line breaks; single-line input gets them collapsed | ✅ PASS |
| E15 | type=number field: non-numeric value is skipped (never forced); numeric value fills | ✅ PASS |
| E16 | Shadow DOM (open) fields and aria-label / aria-labelledby / autocomplete signals | ✅ PASS |
| E17 | Page 13 decorated labels: "Post Title (max 70 characters) *" and "Meta Description" match plain rules; wildcard rule works | ✅ PASS |
| E18 | Iframe rich-text editors (TinyMCE-style contenteditable body, designMode body) borrow the label of the textarea they replace | ✅ PASS |
| E19 | Diagnostics report lists fields, clues and verdicts without changing anything | ✅ PASS |

### Smart matching, aliases & diagnostics

| ID | Test | Result |
|---|---|---|
| N01 | Smart matching: all eight requested rule/field pairs match | ✅ PASS |
| N02 | Safeguards: unrelated fields sharing one word never match (First/Last Name, Alternate Email, Company Address vs Name, ...) | ✅ PASS |
| N03 | Priority tiers are reported: exact > normalized > partial > synonym > fuzzy | ✅ PASS |
| N04 | Fuzzy is strict and configurable: threshold, short words, digits | ✅ PASS |
| N05 | Ambiguity: equally suitable different rules are reported, never guessed; exact beats synonym; same value is harmless | ✅ PASS |
| N06 | ALIASES (T2): one rule with four comma-separated names fills all four fields; commas in the value are kept; duplicates removed | ✅ PASS |
| N07 | Aliases: editing and deleting the WHOLE rule; email rule with four aliases | ✅ PASS |
| N08 | LEGACY rules (T11): old-format rules (nameText only, no terms[]) still match, list in the popup and can be edited | ✅ PASS |
| N09 | Page 14 (T1,T3,T4,T5,T7,T8,T12): smart fills, look-alikes untouched, read-only and card fields skipped, existing text replaced on bulk | ✅ PASS |
| N10 | Auto-fill with smart names keeps user content (T8) and skips fuzzy-only matches; bulk applies them | ✅ PASS |
| N11 | Ambiguity in the engine (T6): field left untouched, counted, explained in the report | ✅ PASS |
| N12 | Read-only / disabled fields (T7) are skipped and explained in plain English | ✅ PASS |
| N13 | Website-specific rule (T9) with smart matching applies only to its own website | ✅ PASS |
| N14 | Normalisation (T12): spacing, punctuation, case, underscores, hyphens, camelCase, filler phrases | ✅ PASS |
| N15 | Payment / security fields are never filled even when a rule names them | ✅ PASS |
| N16 | Report model + text: simple English, grouped, real labels, rule/method/explanation, suggested actions, no selectors | ✅ PASS |
| N17 | Multiple open tabs (T10): bulk fill works with smart matching in every tab; counters include smart matches | ✅ PASS |
| N18 | Popup: alias preview shows each comma-separated name; Save keeps ONE rule; value commas untouched | ✅ PASS |
| N19 | Popup: Diagnose shows the grouped plain-English report (no selectors); Copy Report text matches | ✅ PASS |

### Unnamed fields – fill focused field & remember

| ID | Test | Result |
|---|---|---|
| F01 | Unnamed fields are NOT matched by name (the problem), but have stable, distinct fingerprints across page loads | ✅ PASS |
| F02 | Cursor in an unnamed field: probe sees it, fill replaces its text, other fields untouched, events fire once | ✅ PASS |
| F03 | Focused-field safety: password / card / read-only / disabled / nothing focused are refused with a reason; contenteditable child resolves to its editor | ✅ PASS |
| F04 | Remembered field: engine fills ONLY that unnamed field (bulk and auto), reports it as "Field you assigned" | ✅ PASS |
| F05 | Storage: mappings are de-duplicated, scoped per host (www ignored), removed with their rule, cleared with Clear all / Forget | ✅ PASS |
| F06 | tabManager.fillFocused: fills the focused field of a tab; reports no-focus / blocked / protected tabs honestly | ✅ PASS |
| F07 | background: DFA_FILL_FOCUSED fills, remembers only when asked, and rejects unknown rules | ✅ PASS |
| F08 | Popup: every rule has a Fill field button; messages for success/remembered, no focus, protected; Forget button works | ✅ PASS |

### Auto-fill behaviour

| ID | Test | Result |
|---|---|---|
| A01 | Auto: fills empty fields on page load; setting OFF disables it | ✅ PASS |
| A02 | Auto: never touches the focused field; a field the user cleared is not re-filled (explicit run still can) | ✅ PASS |
| A03 | Auto: new rule saved while pages are open fills empty fields without any refresh | ✅ PASS |
| A04 | Auto: framework that mutates DOM on every input event does not cause a fill loop | ✅ PASS |
| A05 | Scripts are injected once: loading the extension twice attaches no second observer/listeners | ✅ PASS |

### Multi-tab bulk processing

| ID | Test | Result |
|---|---|---|
| M01 | ACCEPTANCE: 10 tabs, add rules -> all filled/replaced; edit description -> bulk again updates all tabs without refresh | ✅ PASS |
| M02 | Failure isolation: blocked, closed-mid-run, loading, sleeping, navigating, internal, web-store and no-extension tabs | ✅ PASS |
| M03 | Bounded concurrency (<= 4 tabs at once) and all 14 tabs still processed | ✅ PASS |
| M04 | Website-specific rules only affect their own domain; global applies everywhere; site beats global | ✅ PASS |
| M05 | Repeated bulk runs are idempotent across tabs (no duplicate insertion) | ✅ PASS |
| M06 | background.js: overlapping bulk requests are rejected as busy; empty rule set reports honestly | ✅ PASS |
| O02 | Pinned panel after an extension reload: the cut-off copy removes its panel, a fresh copy takes over and draws a working one | ✅ PASS |
| B01 | Buttons: remembered per site or per family; the site's own entry wins; forget works | ✅ PASS |
| B02 | Teach mode: hovering and clicking a page button never triggers it; the card lists matching tabs, Save only stores it for the family, Press sends the ticked tabs | ✅ PASS |
| B03 | Clicking: waits for a disabled Post to enable, clicks once per page, picks the button in the filled form, refuses to guess | ✅ PASS |
| B04 | After Fill all: clicks only on fully filled tabs, one by one, and notes why others were skipped | ✅ PASS |
| B05 | Typed button names: text, label, id or name; order decides; #id may be any element; look-alikes are not guessed | ✅ PASS |
| B06 | Typed names work on every filled tab; the taught button goes first; unrelated tabs stay out of the report | ✅ PASS |
| M08 | Shortcuts: none uses a key Chrome keeps for itself (Alt+Shift+B was silently left unassigned), and all are different | ✅ PASS |
| B07 | Scan and press: every open website is checked, nothing is pressed by scanning, pressing goes tab by tab | ✅ PASS |
| B09 | A tab frozen by Chrome is listed as asleep by the scan, and woken (then left again) before it is pressed | ✅ PASS |
| B08 | Picked button goes into the Button names list once; a picked element beats its look-alikes | ✅ PASS |
| P12 | Popup sections: one tab at a time, arrow keys move, editor hides once rules exist, Edit brings it back | ✅ PASS |
| O03 | Pinned mode is the popup kept open: popup-sized, drag strip, and no path in pinned mode opens the side panel | ✅ PASS |
| M07 | No tabs / only internal tabs: reports zero discovered (no fake success) | ✅ PASS |

### Popup UI

| ID | Test | Result |
|---|---|---|
| P01 | Popup: add rule via form -> saved immediately, listed with names/value/scope; form cleared | ✅ PASS |
| P02 | Popup: Edit loads the rule; Update saves in place (no duplicate) | ✅ PASS |
| P03 | Popup: Delete removes one rule; Clear All removes all (after confirm) | ✅ PASS |
| P04 | Popup: validation errors shown (empty name / empty value / site rule without domain) | ✅ PASS |
| P05 | Popup: "Add Rule & Fill All Open Tabs" saves the rule, calls background once, shows real counts | ✅ PASS |
| P06 | Popup: honest errors — background failure, zero matches, no rules, blocked tabs listed | ✅ PASS |
| P07 | Popup: auto-fill toggle persists to storage | ✅ PASS |
| P08 | Popup: rules keep their order; editing never moves a rule; move up/down and moveRule reorder | ✅ PASS |
| P09 | Popup: Diagnose "Add rule" puts the missing field name into the editor and focuses the value box | ✅ PASS |
| P10 | Shortcut picker: lists rules in order, suggests the match, number key fills the focused field and remembers it | ✅ PASS |
| P11 | Walk-through: after a pick the picker jumps to the next field with no rule; Tab skips; known and filled fields are passed over | ✅ PASS |
| X01 | Site families: familyOf, *.domain keys apply to every subdomain, forget and workspace files keep them | ✅ PASS |
| X02 | Pick once on one *.mn.co network, every other network fills with no picking (single field only) | ✅ PASS |
| W01 | Workspaces: save keeps order and remembered fields; load replaces rules; same name overwrites | ✅ PASS |
| W02 | Workspaces: export file -> import (another profile) gives the same rules, order and remembered fields; bad files rejected | ✅ PASS |
| W03 | Popup: Save as workspace, state shows Saved / Unsaved changes, Load from the list | ✅ PASS |
| O01 | Pinned panel: opens over the page from storage, minimises to a pill, and Fill field still targets the last page field | ✅ PASS |
| M07 | background.js answers every message type the assistant page sends (no silent "no response") | ✅ PASS |
| W04 | Popup: Paste text imports a copied workspace (no file needed); garbage is rejected with a message | ✅ PASS |
