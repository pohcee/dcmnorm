# Task 2 report

Status: DONE. Commit 4670f17 "feat(viewer): import SafeBridge local viewer at b7e3ed3dd339 with its tests" (142 app files + harness/tests).

Tests: `npm test` 38/38 (33 ported: 6 file-index, 20 wasm-source, 7 texture-first; plus 2 closure, 3 existing package tests). `npm run test:ui` 5/5 (Chromium). SafeBridge base: node 33 (run in a git-archive export), Playwright spec has 5 test() cases (counted, not run in SB harness).
TDD RED: closure.test.js failed with "Cannot find module scripts/closure.mjs" before closure.mjs was in place; GREEN after.

Notes/deviations:
- Copied from `git archive b7e3ed3dd339` export; list = collectAppFiles() minus dcmnorm-wasm-0.26.0, plus local/index.html, manifest.webmanifest, sw.js (collectAppFiles does not list the page itself), plus two nested package.json ({"type":"module"}) in app/js/viewer/local and app/portal/js/import/engine, needed so node can import the ESM .js files (not in the closure).
- Only edits to imported files: the two wasm paths.
- closure.mjs: manifest is the page's sibling manifest.webmanifest.
- Test edits: paths, fixtures.mjs import, wasm dir file `VERSION` (ours) vs `VERSION.md` (SB), module-path regex.
- Extra file: test/browser/import-engine-fixtures.mjs (needed by file-index .zip test).
- Harness: playwright.config.js with globalSetup test/ui/server.js (static server on free port, sets DV_UITEST_WEB); test/ui/fixtures.js fails on console errors and off-origin requests. Pages are served over a real Chrome network stack (SB fulfills from disk to dodge ERR_NETWORK_CHANGED flakes); no flakes seen.
- .gitignore: added test/ui/artifacts/.
- Requires `npm run sync-wasm` before tests (app/vendor/dcmnorm-wasm is gitignored).
