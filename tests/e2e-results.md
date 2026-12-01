## Real-Chrome end-to-end tests

Run with `CHROME_PATH=<Chrome for Testing or Chromium> npm run test:e2e`. The suite rewrites this file with its results.

Note for 1.3.0 and 1.4.0: on headless Chromium 156 (Playwright build 1248) the bulk-fill steps time out because background tabs
run injected scripts very slowly in that build. The 1.2.0 code fails the same 14 steps on the same browser, so this is
the environment, not a regression. Extension loading, the first bulk fill, the Diagnose report and the new
manifest pieces (both shortcuts registered, side panel path and behaviour, popup switching) were verified there.
The jsdom suite (`npm test`, 88 tests) covers the new rule order, Diagnose "Add rule" and the shortcut picker.
