<div align="center">

<img src="icons/icon128.png" width="72" height="72" alt="">

# Dynamic Form Assistant

**Write a rule once. Fill every open form with it.**

A Chrome extension for people who type the same company name, email, address and description into dozens of web forms.
You save rules like `Company Name → Northwind Studio`, and it fills or replaces the matching fields in all your open tabs.
It never opens or reloads a page, and it presses a button only if you picked or typed that button yourself.

![Manifest V3](https://img.shields.io/badge/Manifest-V3-0c6b58?style=flat-square)
![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-0c6b58?style=flat-square)
![No dependencies](https://img.shields.io/badge/runtime_deps-0-0c6b58?style=flat-square)
![Tests](https://img.shields.io/badge/tests-106_passing-0c6b58?style=flat-square)

</div>

<p align="center">
  <img src="docs/popup-light.png" width="360" alt="The Rules section in light mode: five numbered rules laid out like a completed form, with the Fill all open tabs button fixed at the bottom">
  &nbsp;&nbsp;
  <img src="docs/popup-dark.png" width="360" alt="The same view in dark mode">
</p>

---

## What's new in 1.9

**New logo (1.9.2).** A small label above a filled line, with the cursor still in the next one, in the same green as the panel. The source is [`icons/icon.svg`](icons/icon.svg).

**The pin keeps the popup open (1.9.1).** It used to look and behave much like the side panel. Now it is the popup itself, at popup size, staying on top while you work in the page.

**Four sections instead of one long page.** **Rules**, **Buttons**, **Workspaces** and **Report** each have their own tab, and **Fill all open tabs** stays at the bottom of every one. The panel reopens on the section you used last. The button also says what it will press afterwards.

**Pick a button once, press it everywhere.** Press <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>J</kbd> (or **Buttons → Pick a button on this page**) and click the button. Your other open websites are checked for the same one and listed; untick any you want to leave out, then **Press on N tabs**. Nothing is pressed before that. Greyed-out, already pressed and look-alike buttons are skipped. **Save only** keeps the button for after each fill without pressing it now.

<p align="center">
  <img src="docs/pick-button.png" width="460" alt="Card next to a Post Now button listing the open tabs that have the same button, with a Press on 3 tabs action">
  &nbsp;&nbsp;
  <img src="docs/buttons.png" width="320" alt="The Buttons section after checking the open tabs: three ready, one without a match, one greyed out">
</p>

A tab that Chrome has put to sleep is listed as asleep. It is shown for a moment when its turn comes, checked, and pressed only if the button is there.

### 1.8

**Type the button names yourself.** Under **Buttons → After every fill**, list the buttons to press after filling, the same way you list field names: `Post Now, Submit, #publish-btn`. A plain entry matches the button's text, label, id or name; `#something` matches only that id. The list works on every site. On each filled tab the first entry found is pressed, and a button you taught for that site goes before the list.

The choose-the-button shortcut is now <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>J</kbd>. The 1.7 key, Alt+Shift+B, was never assigned by the browser.

### 1.7

**Fill, then press the button.** Show the extension the button once (Post, Submit, Send) and **Fill all open tabs** clicks it on every tab after filling.

1. On one of the forms, press <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>J</kbd> (or **Pick a button on this page** in the assistant) and click the button. That click is caught, so nothing is sent. A disabled Post button works too.
2. Pick **this site** or **all *.mn.co** and press **Save only**.
3. From then on, after <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>F</kbd> fills your tabs, it clicks the button with the same text on each one, one tab at a time with a pause between them (3 s by default, set next to the switch).

It clicks only on a tab where every matching field was filled with something new, waits up to 4 s for a disabled button to turn on, and clicks at most once per page load, so running the fill again never posts twice. When several buttons look the same it prefers the one in the form it just filled, and if it still cannot tell, it clicks nothing. Every skipped tab gets a reason in the report. Auto-fill never clicks anything.

### 1.6

**One pick for a whole family of sites.** Sites that share a platform, like every Mighty Networks community on `*.mn.co`, can share a remembered field. In the picker, click the site name next to **Remember on** so it reads **all *.mn.co**, then pick the rule once. From then on **Fill all open tabs** (<kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>F</kbd>) fills that field on every `*.mn.co` tab you have open, including networks you have never visited. If the field's placeholder names the community, it still matches, as long as it is the only field of its kind on the page; with two look-alike fields nothing is guessed.

### 1.5

**Teach a whole form in one go.** Press <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>K</kbd> in the first unnamed field and pick a rule. The picker then jumps to the next field that no rule covers, so a whole form takes one key per field (<kbd>Tab</kbd> skips a field, <kbd>Esc</kbd> stops). After that, **Fill all open tabs** (<kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>F</kbd>) fills those fields on every open tab of that site, with no picking.

<details>
<summary>1.4</summary>

| | |
|---|---|
| **Workspaces** | Save your current rules as a named workspace ("Directory listings", "Job applications") and load it back in one click, a month later or right after switching to another set. |
| **Workspace files** | Export any workspace to a `.json` file on your computer and import it in another Chrome profile, another browser install or another machine. Rule order and remembered fields come along. |
| **Pinned on page** | The third view mode now pins the assistant on top of the website itself. Clicking the page no longer hides it; it stays on every tab until you minimise or close it. |
| **Remembered fields, visible** | Fields you assigned with the shortcut are listed per site, each with its own Forget button, so you can see what the extension has stored. |

</details>

<details>
<summary>1.3</summary>

Fill-field shortcut (<kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>K</kbd>), stable rule order with drag to reorder, side panel mode, **Add rule** straight from the Diagnose report, and styled confirm dialogs.

</details>

## Install

1. Download or clone this repository.
   ```bash
   git clone https://github.com/Sathvik-Dandu/Autofill-form.git
   ```
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and pick the folder that contains `manifest.json`.
4. Pin the extension from the puzzle-piece menu.

Brave and other Chromium browsers work the same way: open `brave://extensions` (or `edge://extensions`), turn on Developer mode and load the same folder.

Tabs that were already open work straight away; there is no need to refresh them.
For `file://` pages, open the extension's **Details** and allow access to file URLs.

## Everyday use

1. Open the sites and forms you want to fill.
2. In the assistant, type a **Field name** (add other names for the same field with commas: `Company, Company Name, Organization`) and a **Value**.
3. Pick **Every site** or **One site** (the current site is filled in for you).
4. Press **Save and fill open tabs**. Every open http/https tab is scanned and filled.

Changed your description? Press **Edit**, change the value, then **Update and fill open tabs**. Every open form gets the new text, no refresh needed.

### Keyboard shortcuts

| Shortcut | What it does |
|---|---|
| <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>K</kbd> | Open the rule picker on the field that has your cursor |
| <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>F</kbd> | Fill / replace in all open tabs (result shows on the toolbar badge) |
| <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>J</kbd> | Choose the button to click after filling (Post, Submit…) |
| <kbd>Ctrl</kbd> <kbd>Enter</kbd> | In the Value box: save and fill |

Inside the picker: <kbd>1</kbd>–<kbd>9</kbd> picks a rule by its number, <kbd>↑</kbd> <kbd>↓</kbd> move, <kbd>Enter</kbd> fills, <kbd>Esc</kbd> closes.
Pressing the shortcut again also closes it. Any other key closes it and goes to the page as normal.

`Alt+Shift+K` was chosen because Chrome, Windows and the big web apps (Gmail, Google Docs, Notion, GitHub) don't use it.
You can change the shortcuts at `chrome://extensions/shortcuts`; the assistant always shows the keys you actually set.

### Workspaces

<p align="center">
  <img src="docs/workspaces.png" width="380" alt="Workspaces section showing the current workspace marked Saved, two saved workspaces with Load, Export, Copy, Rename and Delete, and the import buttons">
</p>

A workspace is a named copy of your rules, in their order, plus the unnamed fields you taught it.

- **Save** writes the current rules into the active workspace. **Save as new** starts another one.
- The badge next to the name tells you whether the rules you are using now are **Saved** or have **Unsaved changes**.
- **Load** swaps your current rules for the workspace's. If the current rules aren't saved anywhere, the dialog says so before anything is replaced.
- **Save** keeps a workspace inside the current browser profile only. To use it somewhere else, export it.
- **Export** writes `Downloads/Form Assistant/<name>.form-workspace.json` and offers **Show in folder**. If Chrome is set to *Ask where to save each file*, it shows a Save dialog: pick a folder you'll find again.
- **Copy** puts the workspace on the clipboard instead, so no file is involved at all.
- **Import file** reads an exported file, and **Paste text** imports a copied one. Importing never overwrites: a name that already exists gets "(2)". You can also drop the file onto the Workspaces section.
- From the toolbar popup, Export and Import file open in a full tab first. Chrome closes a popup as soon as a file or Save dialog opens, which used to cancel the export.

#### Moving a workspace to another profile or to Brave

1. In the profile that has it: **All workspaces** → **Export** (or **Copy**) next to the workspace.
2. In the other profile or browser, install the extension (see [Install](#install); Brave uses `brave://extensions`).
3. Open the assistant → **All workspaces** → **Import file** and pick the file (or **Paste text** and paste) → **Load**.

The file is plain JSON, so you can read it, keep it in a backup folder, or edit a value by hand.

### Fields without a name

<p align="center">
  <img src="docs/remembered.png" width="380" alt="Help box explaining the Alt Shift K shortcut, with a list of fields remembered on the current site, each with a Forget button">
</p>

1. Click into the field on the page.
2. Press <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>K</kbd> and pick the rule (press its number).
3. The picker moves on to the next field that no rule covers. Pick again, or press <kbd>Tab</kbd> to skip it, until the form is done.
4. With **Remember** on, the extension stores where each of those fields sits on the site. From then on they fill by themselves, through auto-fill and **Fill all open tabs**, on every tab of that site, and the picker marks them **Saved**.

Each site has to be taught once, because a field with no name gives the extension nothing to go on until you say what it is. Guessing would put the wrong data in forms.

The list under the help text shows every field remembered on the current site, and each can be forgotten on its own.
If Chrome hasn't assigned the shortcut (another extension took it), the assistant says so and links to the shortcuts page.

### The rule picker

<p align="center">
  <img src="docs/picker.png" width="460" alt="The picker open under an unnamed field, listing three numbered rules with the first highlighted">
</p>

- It lists the rules that apply to the site, numbered in your rule order, so rule 3 is always <kbd>3</kbd>.
- If a rule already matches the field by name, it is highlighted and marked **Match**, so <kbd>Enter</kbd> is enough.
- The field keeps the cursor the whole time. Typing anything else closes the picker without getting in the way.
- With **Remember on site** ticked, a field you picked by hand is recognised next time and filled automatically, by both auto-fill and the bulk button.
- Payment, password, file, read-only and disabled fields are refused, with a short message saying why.

### Popup, side panel or pinned popup

<p align="center">
  <img src="docs/pinned.png" width="720" alt="The popup kept open over a website form while the user types in the page">
</p>

The three icons in the header decide what the toolbar icon opens:

| Icon | Opens as | Stays open |
|---|---|---|
| Popup | Chrome's standard popup | Until you click the page |
| Side panel | Docked beside the page | Until you close the panel |
| Pin | The same popup, kept on top of the website on every tab | Until you minimise or close it |

Chrome always closes its own popup when you click elsewhere, so the pin draws the same popup, at the same size, on the page itself. It can be dragged by the strip at its top and remembers where you put it. Minimise shrinks it to a small pill in the corner; click the pill to bring it back.
You can click and type on the page while it is open, and **Fill field** still fills the field you were last in.
On pages Chrome protects (`chrome://`, the Web Store) nothing can be drawn over the page, so the toolbar icon opens the normal popup there.

### Diagnose: why wasn't a field filled?

<p align="center">
  <img src="docs/diagnose.png" width="380" alt="Diagnose report with a summary row and fields grouped as filled, needing attention and skipped; unmatched fields have an Add rule button">
</p>

**Diagnose current tab** lists every field on the page in plain English, grouped as *Successfully filled*, *Needs attention* and *Skipped*, with the rule that was used, how it matched, and what to do about problems.
Fields that have a name but no rule get **Add rule**: the name goes into the editor and the cursor lands in the Value box.
Diagnose never changes the page. Technical detail (element ids, raw clues) goes to the browser console.

### Deleting things

<p align="center">
  <img src="docs/confirm.png" width="300" alt="Delete confirmation dialog showing the rule's names and value, with Cancel and Delete rule buttons">
</p>

## How matching works

The extension tries these in order and uses the first that fits; a stronger match always beats a weaker one.

1. **Exact.** The site's field name equals one of your names.
2. **Same after cleaning.** Ignores capitals, punctuation, `_` / `-`, camelCase and filler such as "Please enter your…".
3. **One extra word.** Your name plus one harmless word: `Company` fills "Company Name".
4. **Same meaning.** Built-in equivalents: company = business = organization, phone = mobile, email = mail, website = URL, zip = postal code, and so on.
5. **Very close spelling.** `Organisation` ≈ `Organization`. Every meaningful word needs a near-identical partner.

**Safeguards.** An extra meaningful word blocks a match, so `First Name` never fills "Last Name" and `Email` never fills "Alternate Email".
If two different rules fit one field equally well, nothing is filled and Diagnose tells you.
A site-specific rule beats a global one for the same field.
Close-spelling matches are only applied when you press the bulk button, never by background auto-fill.

**Signals read from the page:** `<label for>`, wrapping labels, `aria-label`, `aria-labelledby`, placeholder, `name`, `id`, `title`, `autocomplete` and short nearby text.
Works with text-like inputs, textareas, single `<select>`, `contenteditable`, open shadow DOM, iframes, and TinyMCE / CKEditor-style editors.

### Bulk button vs. auto-fill

| | Bulk button | Auto-fill (Auto switch) |
|---|---|---|
| When | You press it | Page load, single-page-app navigation, forms added later |
| Existing text | Replaced | Never overwritten |
| Field you're typing in | Updated | Skipped |
| Field you cleared | Refilled | Left empty |

### Never touched

Passwords, card numbers, CVV, OTP and other payment or security fields, file inputs, hidden, disabled and read-only fields, invisible or off-screen honeypots, checkboxes and radios. Forms are never submitted.

## Privacy

Rules and workspaces live in `chrome.storage.local` on your machine, and exported workspace files go wherever you save them. Nothing is sent anywhere: the extension has no server and makes no network requests.
It asks for `tabs`, `scripting` and access to http/https pages because filling forms in your open tabs needs them; `sidePanel` powers the docked view; `downloads` saves exported workspace files. The pinned panel is the extension's own page shown in a frame, so the website cannot read it.

## Project layout

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest, shortcuts, permissions |
| `sidepanel.html` / `.js` | Side panel entry point (opens the assistant in panel layout) |
| `popup.html` / `.css` / `.js` | The assistant UI (same page runs as popup, side panel and window) |
| `background.js` | Service worker: bulk jobs, shortcuts, how the toolbar icon opens |
| `tabManager.js` | Finds tabs and frames, injects on demand, bounded concurrency, retries |
| `content.js` | In-page engine: bulk pass, debounced auto-fill, the shortcut picker, the pinned panel |
| `fieldDetector.js` | Finds eligible fields and their label signals |
| `fieldMatcher.js` | Tiered matching, ambiguity detection, explanations |
| `formFiller.js` | Native value setter plus input/change events (React, Vue, Angular friendly) |
| `diagnostics.js` | Plain-English report model and copyable text |
| `storage.js` | Rules, order, settings, workspaces and workspace files, with serialised writes |
| `tests/` | jsdom suite, real-Chrome suite, test pages |

## Development

```bash
npm install
npm test            # 106 tests in jsdom, about 8 seconds, no browser needed
npm run test:e2e    # real Chrome; set CHROME_PATH to Chrome for Testing or Chromium
npm run serve       # test pages at http://localhost:8765/pages/index.html
```

Branded Chrome builds block `--load-extension`, so the end-to-end suite needs Chrome for Testing or Chromium.
Reliability details and known limits are in [`TEST_REPORT.md`](TEST_REPORT.md).

## Limits

- Very different wording still needs an extra name on the rule; matching is strict on purpose.
- Chrome-protected pages (`chrome://`, the Web Store) can't be scripted. Sleeping tabs are reported, not reloaded.
- Custom dropdown widgets (Select2, React-Select) and some rich-text editors may refuse programmatic input. Diagnose will say so.
