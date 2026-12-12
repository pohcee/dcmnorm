### Task 3: Remove server-only code, keeping the source seam

**Files:**
- Delete:
  - from `app/js/viewer/`: `render-socket.js`, `render-bulk-http.js`, `study-workspace.js`, `study-notes.js`,
    `reading-bar.js`, `viewer-metrics.js`, `report-adapter.js`, `report-panel.js`, `viewer-reporting.js`;
  - from `app/js/`: `reading.js`, `reading-station.js`, `report-view.js`, `reporting/`, `study-warmer.js`,
    `source-sync.js`, `dicomweb.js`, `asset-version.js`.
- Modify:
  - `app/local/index.html`: remove those `<script>` tags, and the reading-bar, report-panel, profile-modal and
    account-menu markup.
  - `app/js/viewer/viewer-main.js`: remove the token/portal block, `/config/client`, bucket metadata, QIDO priors, notes,
    reading bar and reporting init. Startup is `startViewer(source)` only.
  - `app/js/utils.js`: keep only `hasPerm` and the escape/format helpers the remaining files call; grep each export.
  - `app/js/cache-manager.js`: memory backend only.
  - `app/js/viewer/study-source.js`: keep the contract; drop the RemoteStudySource factory; add `StudySource.register(kind, factory)`.
  - `measurement-save.js` / `key-images.js`: replace the workspace calls with a no-op save hook,
    `DVHooks.onMeasurementsChanged(records)` / `onKeyImagesChanged(list)`. Phase 5 wires sinks.
  - `registration-controller.js`, `hanging-protocol-client.js`: remove the API clients; keep the local and localStorage
    paths.
- Create: `viewer/test/fake-remote-source.js`, a `StudySource` with capabilities
  `metadata, render, imageTexture, imageStackTexture, mprVolumeTexture, mprReformat, movie, warm` and `textureFirst` false.
  It answers from the WasmStudySource underneath and records which actions were asked.
- Test: `viewer/test/seam.test.js`, plus `viewer/test/ui/local-viewer.spec.js` additions.

**Interfaces:**
- Produces: `StudySource.register(kind: string, factory: (opts) => StudySource)` and `StudySource.create(kind, opts)`, so a host
  (SafeBridge) can register `remote`. Produces `globalThis.DVHooks` with the two hooks (the global is named `SBHooks` until
  Task 5 renames it).

- [ ] **Step 1: Failing tests:**
  - `seam.test.js` `remote-capable source drives gated paths`: a viewport controller given `fake-remote-source` with
    `textureFirst` false requests `render` before `imageTexture` for a CT. It asks `mprReformat` when MPR opens without
    `mprVolumeTexture`.
  - `closure.test.js` `no deleted module is referenced`: none of the deleted basenames appear in `collectAppFiles()` or
    in any file under `app/`.
  - Spec `no server-only UI`: `#reading-bar`, `#report-panel` and the account menu aren't in the DOM. Every visible
    toolbar button clicked once logs no console error.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Make the deletions and edits above.
- [ ] **Step 4:** Run `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(viewer): drop SafeBridge server modules; keep StudySource seam and capability-gated paths`.

