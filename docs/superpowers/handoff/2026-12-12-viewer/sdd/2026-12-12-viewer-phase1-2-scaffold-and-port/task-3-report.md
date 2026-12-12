# Task 3 report: remove SafeBridge server-only code, keep the StudySource seam

Status: DONE (with concerns below)
Commit: `4bd2fa3 refactor(viewer): drop SafeBridge server modules; keep StudySource seam and capability-gated paths` (branch `viewer/design`, not pushed)

## What was done

- **Deleted** (git rm), exactly the brief's list: `app/js/viewer/{render-socket,render-bulk-http,study-workspace,study-notes,reading-bar,viewer-metrics,report-adapter,report-panel,viewer-reporting}.js`, `app/js/{reading,reading-station,report-view,study-warmer,source-sync,dicomweb,asset-version}.js`, `app/js/reporting/`.
- **`app/local/index.html`**: removed those `<script>` tags (and `sb-version` meta), the reading bar, report panel, profile modal, account menu (`#rb-account`), and the hidden server-only toolbar buttons `#btn-report-toggle`, `#btn-save-study` and the working set's `#study-save-status` line. Added `<script src="../js/viewer/hooks.js">` before `measurement-save.js`.
- **`viewer-main.js`** (714 -> 402 lines): no token/portal block, `/config/client`, bucket metadata/completeness, QIDO priors, notes, reading bar, reporting, metrics, warmer or render socket. Startup is the local shell -> `startViewer(source)` only. Client config is `VIEWER_CLIENT_CONFIG` (view only). Priors come from `source.studies()` (`sourceRelatedStudies`). `KeyImages` / `SBFindingsPanel` / `SBMeasurementSave` init inside `startViewer` (`initStudyTools`); `SBMeasurementSave.init` is no longer gated on `server`, so the save hook is live in local mode.
- **`utils.js`** (1240 -> 254 lines): every export grepped. Kept `hasPerm` (and its legacy list) and `getUrlParameters`, plus the GPU-path and display-quality helpers (see "Kept beyond the brief"). Escape helpers stay in `html-escape.js` (unchanged). Added a `module.exports` guard.
- **`cache-manager.js`** (1667 -> 145 lines): `MemoryCacheManager` and the three pools (`opfsCache`, `opfsVolumeCache`, `opfsThumbnailCache`, names unchanged for callers) only.
- **`study-source.js`**: contract and capability lists kept; `RemoteStudySource` and `SBStudySource.remote` removed; added `SBStudySource.register(kind, factory)`, `create(kind, opts)`, `kinds()`. `"wasm"` is registered built in; `SBStudySource.wasm(opts)` = `create("wasm", opts)`. Unknown kind throws `no StudySource registered for "<kind>"`.
- **Save hooks**: new `app/js/viewer/hooks.js` defines `globalThis.SBHooks` with no-op `onMeasurementsChanged(records)` / `onKeyImagesChanged(list)` (keeps any host-set function; `module.exports` guard). `measurement-save.js` calls `SBHooks.onMeasurementsChanged(workspaceRecords())`; `key-images.js` calls `SBHooks.onKeyImagesChanged(items)` at the three former `SBStudyWorkspace.changed()` sites.
- **`hanging-protocol-client.js`**: API store, token parsing and fetch wrapper removed; `createStore(opts)` is the localStorage store (same interface; `errorMessage` kept for the dialogs).
- **`registration-controller.js`**: `/viewer/registrations` client removed; replaced by `frCreateMemoryRegistrationStore()` (page-memory list/save/remove with ids and versions, `store` answers 404). A host can still pass `{ api }`.
- **`mpr-controller.js`**: one small behaviour change: the GPU volume path in `activate()` now also requires `sourceCan("mprVolumeTexture")` (so a source without it gets `studies.mprReformat` only, never a refused `mprVolumeTexture` background request). Needed for the brief's "asks mprReformat when MPR opens without mprVolumeTexture".
- **`study-store.js`**: `searchRelatedStudies` (QIDO via dicomweb.js) and its `BUCKET_*` constants removed.
- **`wasm-source.js`**: dropped the `globalThis.RenderSocket.isInteractiveRequest` fallback.
- Comment-only rewording in `hanging-dialogs.js`, `hanging-protocol.js`, `measurements.js`, `surface-manager.js`, `study-store.js`, `view-state.js`, `viewport-controller.js`, `viewport-grid.js`, `portal/portal.css`, `portal/viewer.css` so no file names a deleted module. `toolbar-overflow.js`: dropped the two selectors of the removed buttons.
- `PORTED_FROM.md`: a "Removed after import (Task 3)" section.

## Tests

- New `viewer/test/fake-remote-source.js`: `FakeRemoteSource(inner, { without })` / `createFakeRemoteSource({ inner, without })`, kind `remote`, capabilities `metadata, render, imageTexture, imageStackTexture, mprVolumeTexture, mprReformat, movie, warm` (never `textureFirst`), answers from the WasmStudySource underneath (`studies.mprReformat` = a render of the series' middle image; movie/warm = `{}`; anything outside its capabilities rejects `REMOTE_UNSUPPORTED_ACTION`), records `asked` / `actions()`.
- New `viewer/test/seam.test.js`:
  - register/create (unknown kind throws, bad args throw, no built-in `remote`, `create("remote", { inner })` gives the fake, `create("wasm", ...)` works);
  - `remote-capable source drives gated paths`: CT pane over the fake asks `studies.render` then `studies.imageTexture`; same pane over the WasmSource asks the texture first and no render; MPR on the 12-slice phantom with the fake `without: ["mprVolumeTexture"]` asks exactly `studies.mprReformat`; the WasmSource never asks `mprReformat`;
  - save hooks: `SBHooks` no-ops by default; `SBMeasurementSave.init` + add/remove a record calls `onMeasurementsChanged` twice.
  The pane is a real `ViewportController` (`Object.create` + stubs, as `local-texture-first.test.js` does) over a real `StudyStore`; the GPU draw is stubbed to fetch the texture through the source. MPR uses the real `MprController`.
- `closure.test.js` `no deleted module is referenced`: no deleted basename (`*.js` names and `reporting/`) is in `collectAppFiles()` or appears in the text of any file under `app/`.
- `local-viewer.spec.js` `no server-only UI`: `#reading-bar`, `#report-panel`, `#rb-account`, `#rb-account-logout`, `#userProfileModal`, `#btn-report-toggle`, `#btn-save-study` absent; none of the deleted globals on `window`; opens SYN-A, shows the CT phantom, clicks every visible+enabled `.patient-info-toolbar` button once (series/instance/frame steps last; Save Image / Save Movie skipped: downloads), closes menus after each; fixture fails on any console error. 17 buttons clicked on the last run (scroll, W/L, zoom, pan, measure, transform, MPR, link, info, layout, protocol, ...).
- Existing tests updated: `local-texture-first.test.js` uses `FakeRemoteSource` instead of `SBStudySource.remote`; spec "start screen" now asserts `getApiHost`, `getRenderWsHost`, `request`, `RenderSocket` are not globals (was: they throw in local mode); spec "one patient opens directly" asserts `#reading-bar` / `#report-panel` have count 0 (were: empty / hidden).

### TDD evidence

RED (tests written first, before any deletion):
- `closure.test.js`: `render-socket.js is in the page closure` (actual `['js/viewer/render-socket.js']`).
- `seam.test.js`: `typeof SBStudySource.register` was `'undefined'`; MPR subtest got `studies.mprVolumeTexture` in what was asked (the fake refused it) besides `mprReformat`.
- Playwright: `no server-only UI` failed (`#reading-bar` count 1); "start screen" and "one patient opens directly" failed on the updated assertions.

GREEN: `npm test` 46/46 pass (was 38); `npm run test:ui` 6/6 pass (was 5).

## Line counts (before -> after)

| File | Before | After |
| --- | --- | --- |
| `app/js/viewer/viewer-main.js` | 714 | 402 |
| `app/js/utils.js` | 1240 | 254 |
| `app/js/cache-manager.js` | 1667 | 145 |

## Kept beyond the brief, and why

- **utils.js GPU/quality helpers** (`probeGpuTextureCapabilities`, `getGpuRenderModeOverride`, `resolveGpuRenderMode`, `isLossyTransferSyntax`, `JPEG_BASELINE_TRANSFER_SYNTAX_UID`, `describeTransferSyntax`, `classifyDisplayQuality`) and `getUrlParameters`: called by viewport-controller, mpr-controller, fusion, study-store, gpu-volume-renderer; removing them breaks rendering/MPR. Not "escape/format" helpers in name, but the brief's rule was "what the remaining files call".
- **`SB_SOURCE_CAPABILITIES` still lists `server` and `register`**: part of the contract a host's source declares; the gates that read them stay.
- **`SurfaceManager` (multi-window) and its wiring in viewer-main** (`viewerStationDecision`, `startSurfaces`), now gated on a host-provided `window.SBReadingStation`. See concern 1.
- **Guarded host hook points left in code** (all `typeof X !== "undefined"` checks, comments reworded): `viewerMetrics` in mpr-controller/viewport-controller, `ReadingBar`/`ViewerReporting` hotkeys in viewport-grid, `ViewerReporting` in findings-panel, `sbBrowserCache.applyStudyVersion` in study-store, `ToolbarMirror.EXCLUDE_IDS = ["reading-bar"]`, the reading-bar/notes selectors in toolbar-overflow, the `viewer-chrome.js` station/reading-session branches (it returns early in local mode). Removing them is more churn with no behaviour change; a later cleanup can take them.
- **Dead CSS** in `portal/viewer.css` / `portal.css` for the report panel, reading bar, notes and save status: only comments were reworded; the rules match nothing now. Left for the restyle/rebrand tasks.
- `StudyStore`'s `headless` / warmer options: tests construct `StudyStore(..., { headless: true })`.

## Concerns

1. **Multi-window**: spec section 10 keeps multi-window "as is", but the brief deletes `reading-station.js`, which is what supplies the station (`SBReadingStation`: screens, window placement, open/adopt surfaces). In the imported local page multi-window was already unreachable (no station setup page, no `viewer-surface.html` in `viewer/app`, the window is never named the primary), so nothing that worked before stops working, and `surface-manager.js` / `toolbar-mirror.js` are untouched. But making multi-window work in the dcmnorm Viewer will need a station object again (ported back from reading-station.js or written anew). Worth a line in the plan.
2. **Toolbar-click spec allows one console error pattern**: stepping series can land on the fixture's MPEG-2 series, which logs "This series is a video, which the SafeBridge Viewer can't play..." as an error (existing app behaviour; the other specs allow the same video errors). The new spec allows that message too.
3. **Interface naming**: the brief says `StudySource.register` / `create`; implemented on the existing global `SBStudySource` (no `StudySource` alias), consistent with "no SB->DV rename yet". Task 5 should rename `SBStudySource` and `SBHooks` together.
4. **Seam test granularity**: the "render before imageTexture" test stubs the GPU draw/upgrade (as the ported texture-first test does) so the `imageTexture` request comes from the stub, triggered by the real `_renderCurrentSeriesImage` gating. The render-vs-texture-first decision under test is real code; the actual WebGL texture path isn't run in Node.
5. The MPR `mprVolumeTexture` gate is a small new behaviour in `mpr-controller.js` (previously only `?render=` and the GPU probe decided). With the WasmSource (has the capability) and any full remote source it changes nothing.

## Fix round 1 (review finding Important 1: the warm path)

Correction: the original report and `fake-remote-source.js`'s header said the fake exercises "Save Movie; warming". That overstated the coverage. The seam test drives only two paths: lossy-first (studies.render before studies.imageTexture) and studies.mprReformat (with mprVolumeTexture left out). The fake answers `movie`, but no test drives Save Movie. `warm` has no viewer-side consumer since study-warmer.js was deleted. Per the controller's ruling, warming is host-provided and `warm` stays in the contract's capability list.

Changes (docs only, no behaviour change):
- `viewer/test/fake-remote-source.js`: the header now says exactly that.
- `viewer/app/js/viewer/study-source.js`: the capability doc drops "warming" from the kept paths and adds "`warm`: no viewer consumer — a host that sets it brings its own warmer."

Commit: 82a7b7b docs(viewer): say what the fake remote source drives; warm has no viewer consumer.

Command: `node --test test/seam.test.js test/closure.test.js` (in viewer/)
```
ok 1 - page closure is complete
ok 2 - a missing file the page names throws
ok 3 - no deleted module is referenced
ok 4 - StudySource.register / create: a host registers a source kind; wasm is built in; an unknown kind throws
    ok 1 - a CT pane asks studies.render before studies.imageTexture (no textureFirst)
    ok 2 - the same pane over the WasmSource (textureFirst): the texture only, no render
    ok 3 - MPR opened without mprVolumeTexture asks studies.mprReformat
    ok 4 - a source without mprReformat (the WasmSource) never asks it
ok 5 - remote-capable source drives gated paths
ok 6 - save hooks: SBHooks.onMeasurementsChanged gets the user's records on every change; both hooks are no-ops by default
# tests 10
# pass 10
# fail 0
```
