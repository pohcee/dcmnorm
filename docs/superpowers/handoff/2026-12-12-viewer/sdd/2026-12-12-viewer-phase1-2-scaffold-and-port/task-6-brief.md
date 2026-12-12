### Task 6: Spec layout, providers and `DcmnormViewer.start`

**Files:**
- Move (git mv; fix relative URLs with `closure.mjs` as the check):
  - `app/local/index.html` → `app/index.html`;
  - `app/js/viewer/*` → `src/viewer/*`;
  - `app/js/viewer/local/{wasm-source,decode-pool,decode-worker,texture-lru}.js` → `src/core/decode/`;
  - `file-index.js` → `src/core/index/`;
  - `app/portal/js/import/engine/*` → `src/core/import/`;
  - `app/js/vendor/viewer-core` → `src/core/viewer-core`;
  - `app/js/{utils,html-escape,cache-manager}.js` → `src/viewer/lib/`;
  - `app/portal/*.css`, `app/css/*`, `app/local/local.css` → `app/css/`;
  - `app/local/vendor` → `app/vendor`;
  - `app/js/vendor/pdfjs-5.7.284` → `app/vendor/pdfjs-5.7.284`.

  The served root becomes `viewer/` and the page is `viewer/app/index.html`, which references `../src/...` relatively.
  `test/ui/server.js` serves `viewer/`, and the specs open `app/index.html`. `closure.mjs`'s default root becomes
  `viewer/` and its page `app/index.html`.
- Reduce: `src/core/import/dicom.js` imports only what it uses from `storage-v2` `header-format.js`. Inline `cleanDicom`'s
  dependencies into `src/core/import/clean-dicom.js` and delete `app/js/vendor/storage-v2`.
- Create:
  - `src/core/providers/{file-list.js,directory.js,zip.js}`, implementing spec §5.1 `StudyFileProvider` (`zip` wraps the
    import engine's archive spooling);
  - `src/core/providers/worker-readable.js`: `toSyncSource(r: WorkerReadable): {size, read(offset, length)}`
    (`file` → FileReaderSync; `opfs` → `createSyncAccessHandle({mode:"read-only"})`; `bytes`);
  - `src/start.js`: `DcmnormViewer.start({ provider?, sink?, plugins?, branding? })`.
- Modify: `local-shell.js` → `src/viewer/open-shell.js`. Its pickers construct providers. `file-index.js` and the decode
  worker consume `WorkerReadable` instead of raw `File`s.
- Tests: `viewer/test/providers.test.js`; spec additions.

**Interfaces:**
- Consumes: `StudySource.create` (Task 3), `applyBranding` (Task 4), `DVHooks` (Task 3/5).
- Produces:
  - `interface StudyFileProvider` exactly as spec §5.1;
  - `toSyncSource`;
  - `DcmnormViewer.start(opts): Promise<{ close(): Promise<void> }>`: without `provider` it shows the open screen; with one
    it opens it directly. `plugins` is passed to `can()` gating (`protocolStore`, `registrationStore`, `reporting`,
    `identity`).

- [ ] **Step 1: Failing tests:**
  - `providers.test.js`: `FileListProvider lists picked files with paths` (Node `File` objects with `webkitRelativePath`
    shimmed); `toSyncSource(bytes) reads ranges`; `zip provider lists entries` (build a stored-method zip in the test).
  - Spec: `unsupported browser`: with `WebGL2RenderingContext` deleted by an init script, the start screen shows the
    unsupported message and no console error.
  - Spec: `second open resets`: open folder "alpha", then "both". The study list equals "both"'s, and
    `performance.getEntriesByType("resource")` worker count is unchanged after the second open (old pool terminated).
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Moves first (closure test green after the moves), then providers, then `start.js`.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS.
- [ ] **Step 5: Commit** `refactor(viewer): spec layout, read-seam providers, DcmnormViewer.start`.

