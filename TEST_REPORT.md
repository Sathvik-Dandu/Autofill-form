# Dynamic Form Assistant — Test Report

Version 1.2.0 (adds Fill field / Remember for unnamed fields; v1.1.0: smart matching, aliases, plain-English diagnostics). Run on: Chrome for Testing 153 (Linux, headless) + Node 22 / jsdom.
Re-run yourself: `npm install && npm test && npm run test:e2e`

**Summary: 101 tests, 101 passed, 0 failed.** (81 automated jsdom tests + 20 real-Chrome end-to-end tests.)
During development some tests failed and were fixed before this final run: E07 (the word "type" was wrongly treated as filler), and, after the "only Tags got filled" report, a honeypot-detection gap found by the jsdom suite (off-screen field with a decorated label), now closed. In v1.1.0 one existing test (U04) was changed on purpose: it used to assert "newest rule wins" for two equally suitable rules; it now asserts the new required behaviour (reported as ambiguous, never guessed). All other pre-existing tests passed unchanged. While building v1.2.0 the real-Chrome test R20 caught a real bug: a remembered field inside an iframe shared its fingerprint with a top-page field (both "first identical input"), so the top-page field was also filled after a reload. Fingerprints now include the frame (and shadow-root) they belong to.

How to read this: the real-Chrome tests (R01–R15) load the actual unpacked extension, open 12 pages as 12 different "websites" (`siteN.localhost`), and drive the **popup UI** like a user (type a rule, click the buttons). The jsdom tests cover edge cases that are awkward to trigger in a real browser (closed/sleeping/navigating tabs, concurrency, rapid clicks).

## Your requested test list → where it is covered

| Requirement | Tests |
|---|---|
| 1 Standard labels | E01, R01, R02 |
| 2 Different labels, same data | E02, R02 |
| 3 Placeholder-only fields | E03, R02 |
| 4 Existing text replaced | E04a, E04b, R01, R02 |
| 5 Dynamically inserted form | E05a, E05b, R11 |
| 6 React-style controlled input | E06a, E06b (control), R05 |
| 7 Select dropdown | E07, R02 |
| 8 Unmatched field | E08, R03 |
| 9 Multiple forms on a page | E09, R02 |
| 10 Fields that must never change | E10, R04 |
| Multiple tabs at once | M01–M05, R01–R13 |
| Add / edit / delete rules | S01–S05, P01–P03, R07, R15 |
| Global vs website-specific + priority | U04, E13, M04, R09 |
| Repeated bulk-fill clicks | E12, M05, R08 |
| Automatic filling | A01–A05, R11, R12 |
| Decorated labels / rich-text iframe editors / diagnostics ("only Tags got filled" report) | E17, E18, E19, R16, R17 |
| Tab closed during execution | M02, R10 |
| Persistence after browser restart | S06, R14 |

## Your 12 scenarios (v1.1.0) → where they are covered

| Test | Scenario | Covered by |
|---|---|---|
| 1 | One field name, one value (existing behaviour) | E01, E04a, R01, R02, N09 |
| 2 | Four comma-separated aliases, one value | N06, N07, N18, R18 |
| 3 | "Company Name" saved, field is "Company" | N01, N09, R18 |
| 4 | "Email Address" saved, field is "Email" | N01, N09, N07, R18 |
| 5 | "First Name" saved, field is "Last Name" → no match | N02, N09, R18 |
| 6 | Two rules equally suitable → ambiguity reported | N05, N11 |
| 7 | Read-only field skipped and explained | N09, N12, R19 |
| 8 | Existing content kept unless Replace | E04b, N10, N09 |
| 9 | Website-specific rule only on its website | M04, N13, R09 |
| 10 | Multiple open tabs with the new matching | M01–M05, N17, R01, R18 |
| 11 | Legacy saved rules still work | N08 |
| 12 | Extra spaces / punctuation / wording differences | N14, N09 (g15), U01, U03 |


## Unnamed fields (v1.2.0) → where they are covered

| Scenario | Covered by |
|---|---|
| Field has no label/name: not matched, but has a stable fingerprint (ignores generated ids) | F01 |
| Cursor in field → Fill field replaces its text, other fields untouched | F02, R20 |
| Password / card / read-only / disabled / nothing focused are refused with a reason | F03, F08, R20 |
| Remembered field is filled by bulk and auto-fill, only that field, reported as "Field you assigned" | F04, F07, R20 |
| Field inside an iframe | F06, R20 |
| Mappings de-duplicated, per host, removed with their rule, Forget button | F05, F08, R20 |

## Automated tests (jsdom + simulated chrome.* APIs)

**81 passed, 0 failed, 81 total**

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

## Real-Chrome end-to-end tests (Chrome for Testing , unpacked extension, popup driven through its UI)

**20 passed, 0 failed, 20 total**

| ID | Test | Result |
|---|---|---|
| R01 | Popup "Add Rule & Fill All Open Tabs": rule saved, all 12 tabs scanned, company fields filled | ✅ PASS |
| R02 | Popup "Fill / Replace All Open Tabs": every field type filled across all tabs (inputs, textarea, select, contenteditable, table layout, iframe) | ✅ PASS |
| R03 | Unmatched look-alike fields untouched in real Chrome (Company Address / Facebook URL / Curl command …) | ✅ PASS |
| R04 | Protected fields never modified (incl. off-screen & opacity:0 honeypots); only the legit field filled; nothing submitted | ✅ PASS |
| R05 | React-style controlled inputs: framework state received the values (real Chrome) | ✅ PASS |
| R06 | Nothing was submitted and no tab navigated/reloaded | ✅ PASS |
| R07 | Edit description in popup -> "Update Rule & Fill All Open Tabs" -> all tabs get the new text, no refresh | ✅ PASS |
| R08 | Repeated bulk clicks: values unchanged, no duplicate insertion, rule list unchanged | ✅ PASS |
| R09 | Website-specific rule (popup scope toggle): only site1.localhost changes; site-specific wins over global | ✅ PASS |
| R10 | Tab closed while bulk fill is running: job completes, no crash, other tabs processed | ✅ PASS |
| R11 | Auto-fill: NEW tabs opened after rules exist are filled automatically; user-entered content is never overwritten | ✅ PASS |
| R12 | Auto-fill toggle OFF: new tabs are NOT filled; bulk button still works | ✅ PASS |
| R13 | Popup shows honest numbers: tabs found/processed, fields matched/filled/replaced; no problems listed | ✅ PASS |
| R14 | Persistence after full browser restart: rules (and settings) still there | ✅ PASS |
| R15 | After restart: bulk fill works on a freshly opened tab; rule Delete and Clear All work; "no rules" is reported honestly | ✅ PASS |
| R16 | CMS post form: Title ("Post Title (max 70 characters)"), Tags and Description (hidden textarea + iframe rich-text editor + meta description) all filled from the popup | ✅ PASS |
| R17 | Diagnose button: reports every field of the current tab with clues and verdicts (no changes made) | ✅ PASS |
| R18 | Smart matching in real Chrome via popup: alias rule (commas in value) + synonyms fill 10 fields; look-alike, read-only and card fields untouched | ✅ PASS |
| R19 | Diagnose report in the popup: grouped, plain English, colours, Copy text; no selectors shown | ✅ PASS |
| R20 | Unnamed fields in real Chrome: click field -> popup "Fill field" fills it (also inside an iframe), remembers it, reload auto-fills only that field; password/card refused | ✅ PASS |

## Known limitations (not hidden, not faked)

1. **Chrome-protected pages** (chrome://, Chrome Web Store, PDF viewer, `file://` unless you enable "Allow access to file URLs") cannot be scripted by any extension. They are skipped and reported.
2. **Sleeping (discarded) tabs** are reported as "Sleeping", not reloaded, because reloading would disturb your work. Click the tab once and run again.
3. **Tabs still loading** are waited for (up to 4 s); a page that never finishes loading is reported as failed.
4. **Closed shadow DOM** and **cross-origin iframes Chrome refuses to script** cannot be read. Open shadow roots and normal iframes (http/https) are supported. The iframe test (R02) uses a same-origin frame; I did not test a real third-party cross-origin frame.
5. **Rich-text editors**: same-origin iframe editors in the TinyMCE / CKEditor-4 pattern (contenteditable or designMode body, label taken from the textarea they replace) are tested with look-alike pages in jsdom and real Chrome, not with the real TinyMCE/CKEditor libraries. Editors that keep their own internal model (Quill, Draft.js, CKEditor 5) may revert inserted text; the extension re-reads the value and reports "editor-reverted-value" instead of claiming success. Cross-origin editor iframes without a label cannot be matched; use the Diagnose button to see what is visible.
6. **Custom dropdown widgets** (Select2, React-Select, div-based menus) are not `<select>` elements and are not handled.
7. **React/Vue/Angular** are verified with a faithful emulation of React's value tracker (and a control test proving a naive `el.value=` is ignored), not against the real libraries. Standard controlled inputs work by the same mechanism; unusual custom controls may not.
8. **Pages that tolerate only real keystrokes** (some masked-input libraries) may reformat or reject values. These are flagged as failed when the field refuses the value.
9. **CAPTCHAs / anti-bot** are not touched. Forms are never submitted.
10. Real **third-party SEO sites were not tested** (no outbound access from the build environment). Behaviour on them depends on how their forms are built.
11. **Auto-fill only fills empty fields**, by design. It never overwrites typed content. Only the bulk button replaces.
12. **Matching is deliberately strict**: "Company" matches "Company" or "Company Name" but not "Company Address" / "Company URL". If a site uses an unusual label, add that label to the rule's field-name list.
13. **Smart matching is built-in vocabulary, not AI.** Synonyms cover common business-form words (company/business/organization, phone/mobile, email, website/URL, zip/postal, first/last, description/overview/about). Unusual wording ("Enterprise Handle") needs an alias in the rule.
14. **Fuzzy matching only fixes typos in words of 5+ letters** (threshold 0.84 per word). Short words ("Cite" vs "City"), words with digits and transpositions in short words (e.g. "Emial") are deliberately not matched.
15. **Close-spelling matches are applied only by the bulk button**, not by background auto-fill, and are counted in the result line.
16. **Synonyms can create ambiguity.** If you keep separate rules with different values for "Company Name" and "Business Name", a field called "Organization" fits both equally and is reported (not filled) until you merge or rename them.
17. **Diagnose is read-only**, so "Successfully filled" means the field currently holds the rule's value; a matched field that is still empty is shown as "Not filled yet".
18. Payment/security fields are detected by name/label/autocomplete keywords (card number, CVV, expiry, IBAN, SSN, OTP ...). A payment field with an unrelated, unlabelled name could slip through; nothing is filled unless a rule matches its label anyway.

