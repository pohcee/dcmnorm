### Task 2: Import the SafeBridge local viewer verbatim, with its tests

**Files:**
- Create: `viewer/app/` mirroring the SafeBridge site layout for the local page's closure:
  - `app/local/index.html` (from `SB:local/index.html`), `app/local/{local-mode.js,local.css,manifest.webmanifest,sw.js}`,
    `app/local/vendor/*`;
  - `app/js/**`, `app/portal/{viewer.css,portal.css,js/import/engine/*}`, `app/css/brand.css`;
  - `app/js/vendor/{viewer-core,storage-v2,pdfjs-5.7.284}`, the favicon and icons.

  This is exactly the file list `SB:scripts/build-local-viewer.mjs` `collectAppFiles()` returns at `b7e3ed3dd339`,
  except `js/vendor/dcmnorm-wasm-0.26.0/`.
- Modify: `app/js/viewer/local/decode-worker.js` `DCMNORM_WASM_MODULE` and `app/portal/js/import/engine/dicom.js`'s
  import to point at `app/vendor/dcmnorm-wasm/dcmnorm_wasm.js` (the only edits in this task).
- Create: `viewer/scripts/closure.mjs` (port of `collectAppFiles` / `resolveRef` / `pageRefs` / `jsRefs` / `cssRefs`, page =
  `app/local/index.html`).
- Create: `viewer/PORTED_FROM.md` (SafeBridge commit, date, the file list, and the "port by hand from this commit"
  procedure from spec §13).
- Create tests: `viewer/test/{local-file-index,local-wasm-source,local-texture-first,closure}.test.js`,
  `viewer/test/fixtures.mjs` (from `SB:test/local-fixtures.mjs`, `loadWasm` reading `app/vendor/dcmnorm-wasm`),
  `viewer/playwright.config.js`, `viewer/test/ui/{server.js,fixtures.js,local-viewer.spec.js}`.

**Interfaces:**
- Produces: `closure.mjs` exports `collectAppFiles(root = "viewer/app", page = "local/index.html"): string[]`. A missing
  file a page or a module names throws. Later tasks change `page` only.
- Produces: `test/ui/fixtures.js` exports Playwright `test` / `expect`. It fails a test on any console error or any
  request whose origin ≠ the static server's, as `SB:../../test/ui/harness/fixtures.js` does. `server.js` serves
  `viewer/app` on a free port and sets `process.env.DV_UITEST_WEB`.

- [ ] **Step 1:** Copy the files listed above with `git -C ~/code/safebridge show b7e3ed3dd339:<path>`, never from the
  working tree, so the base commit is exact.
- [ ] **Step 2: Failing test** `closure.test.js`, `page closure is complete`: `collectAppFiles()` doesn't throw, and every
  returned path exists under `viewer/app`.
- [ ] **Step 3:** Port the node tests. Only import paths change: `../js/...` → `../app/js/...`, and the wasm dir →
  `app/vendor/dcmnorm-wasm`. Skip `local-mode.test.js` (generated-page checks), `local-viewer-build`, `disc-*`.
- [ ] **Step 4:** Port `local-viewer.spec.js`. Only the harness import, `SITE`, and `WEB()` → `DV_UITEST_WEB` change.
  `beforeAll` builds the fixtures with `test/fixtures.mjs`.
- [ ] **Step 5:** Run `npm test && npx playwright install chromium && npm run test:ui`. Expected: PASS, same test counts as
  SafeBridge at the base commit. Write those counts into `PORTED_FROM.md`.
- [ ] **Step 6: Commit** `feat(viewer): import SafeBridge local viewer at b7e3ed3dd339 with its tests`.

