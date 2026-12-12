# Task 6 report: spec layout, read-seam providers, DcmnormViewer.start

Status: DONE_WITH_CONCERNS (concerns below are scope notes, not failures)

Commits (branch `viewer/design`, not pushed):
- `53d0110` refactor(viewer): spec layout (app/ page, src/ code), storage-v2 reduced to cleanDicom
- `ee3790a` feat(viewer): read-seam providers (files, directory, zip) and WorkerReadable
- `e9676f8` feat(viewer): DcmnormViewer.start; second open resets; unsupported-browser screen

Each commit was tested on its own: `npm test && npm run test:ui` green. The providers commit was tested with the rest
stashed.

## What moved where (git mv)

| Before | After |
| --- | --- |
| `app/local/index.html`, `manifest.webmanifest`, `sw.js`, `local-mode.js` | `app/` |
| `app/local/local.css`, `app/portal/{portal,viewer}.css` | `app/css/` (`dv-brand.css` was already there) |
| `app/local/vendor/{bootstrap,fontawesome,jquery}` | `app/vendor/` |
| `app/js/vendor/pdfjs-5.7.284` | `app/vendor/pdfjs-5.7.284` |
| `app/js/viewer/*.js` (branding.js too, per the ruling) | `src/viewer/` |
| `app/js/viewer/local/{wasm-source,decode-pool,decode-worker,texture-lru}.js` | `src/core/decode/` |
| `app/js/viewer/local/file-index.js` | `src/core/index/` |
| `app/js/viewer/local/local-shell.js` | `src/viewer/open-shell.js` |
| `app/portal/js/import/engine/*.js` | `src/core/import/` |
| `app/js/vendor/viewer-core` | `src/core/viewer-core` |
| `app/js/{utils,html-escape,cache-manager}.js` | `src/viewer/lib/` |
| the 3 ES-module `package.json` markers | one: `src/core/package.json` (the other two deleted) |
| `app/js/vendor/storage-v2/` | deleted; `cleanDicom` inlined as `src/core/import/clean-dicom.js` |

`app/img/` and `app/vendor/dcmnorm-wasm/` did not move.

Closure check: I saved `collectAppFiles()` before the moves (127 files), mapped every old path to its new one, and
compared with the result after (124). Missing after: only storage-v2 (6) and viewer-core's `package.json`. New after:
`src/core/import/clean-dicom.js`, plus `app/vendor/dcmnorm-wasm/{LICENSE,VERSION,package.json}`. The last three appear
because the VENDOR rule is now `app/vendor/<pkg>/`, and that copies dcmnorm-wasm whole, as it does every vendored package.

`scripts/closure.mjs` now defaults to root `viewer/`, page `app/index.html`, VENDOR `app/vendor/<pkg>/`, and pdf.js
`app/vendor/pdfjs-<ver>/`. `test/closure.test.js` checks those defaults. It also checks that the page loads only from
`app/` and `src/`, and that the decode worker and pdf.js are in the closure. Its deleted-module scan covers `src/` too.
`test/ui/server.js` serves `viewer/`, and the spec opens `app/index.html`. `rename.test.js` and `branding.test.js` now
scan `src/` as well.

`package.json` `files` (`app/`, `src/`, ...) already covered the new layout. `bench/` does not reference any app path,
so it needed no change.

## Code edits forced by the moves (relative URLs computed in code)

- `src/core/decode/decode-worker.js`: `DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js"`.
- `src/core/import/dicom.js`: the wasm import goes to `../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js`; `cleanDicom` comes
  from `./clean-dicom.js`.
- `src/viewer/pdf-document.js`: pdf.js base `new URL("../../app/vendor/pdfjs-" + VER + "/", currentScript.src)`.
- `src/viewer/branding.js`: the default `logoUrl` was page-relative `"../img/dv-logo.svg"`. It is now resolved from the
  script's own URL (`../../app/img/dv-logo.svg`), so it works from any page, with a `"img/dv-logo.svg"` fallback under
  Node. Found by the start-screen spec (a 404).
- Import specifiers in `file-index.js`, `wasm-source.js` and `decode-worker.js` (`../import/`, `../index/`,
  `../viewer-core/`).
- `src/core/viewer-core/*`: the "Generated ... do not edit / sha256" headers are replaced, because this copy is now the
  source of truth (spec section 10). Once the directory was no longer under a `vendor/` name, the branding and rename
  scans caught ticket numbers and `SB_STACK_SLAB_MB` in its comments, so those comments were reworded.
- Stale path mentions in comments swept to the new paths (src, app, test, scripts, README). References to SafeBridge
  files that no longer exist were left as they were (e.g. `portal/js/import/import-page.js`, `disc-entry.js`).

## Providers and WorkerReadable (as built)

`src/core/providers/`:
- `index.js` exports `FileListProvider`, `DirectoryProvider`, `ZipProvider`, `memorySpool`, `isProvider(x)` and
  `providerFor(input, {paths?, spool?})`. `providerFor` returns a provider unchanged. It turns a directory handle into a
  DirectoryProvider, a single archive File into a ZipProvider, and any other File[] into a FileListProvider. The module
  also registers `globalThis.DVProviders` for the classic scripts. The page loads it as a module script.
- All three implement spec section 5.1 exactly: `kind` (`"files"` / `"directory"` / `"zip"`), `list(signal)` yielding
  `{id, path, size, lastModified}` (throws `AbortError` when aborted), and `readable(id)`. `DirectoryProvider` adds
  `directoryHandle`.
  - They share `collected.js`, which wraps the import engine's `collect` (`scan.js`/`sources.js`) without changes, so
    `zip` reuses its archive spooling (stored entries become slices; deflated and tar entries are spooled in memory).
  - Two additions beyond the spec, both optional: `list(signal, {progress})` passes `collect`'s progress through, and
    `notes` = `{skipped: {kind: n}, warnings: {code: n}}` keeps the shell's "skipped ..." summary working.
  - `ZipProvider` also accepts .tar/.tgz, because the same engine reads them.
- `worker-readable.js`:
  - `toSyncSource(r)` returns `{size, read(offset, length)}`:
    - `file`: FileReaderSync with 256 KiB block caching (this replaces decode-worker's `blobSource`);
    - `bytes`: a subarray;
    - `opfs`: needs `openReadable(r)` first, because `createSyncAccessHandle({mode:"read-only"})` is async. The worker
      opens these per job and closes them afterwards with `closeReadable`.
  - Other helpers: `readAll`, `readRange(r, offset, length)` (page side, used by the WasmSource's PDF path) and
    `toBytesReadable`.
- The index pass, `indexFiles(input, opts)`, takes a provider or anything `providerFor` can wrap. Items and instances
  carry `readable`, not `blob`, and `index.files` maps id to readable. The decode worker's protocol uses
  `{id, readable, size, frames}`. `WasmStudySource` takes `{provider}` (or the old `{files, paths}`) plus
  `signal`, and `close()` aborts a listing that is still running.
- `test/fixtures.mjs` `memEnv` reads readables (`MemFile` via `{kind:"file"}`, or `{kind:"bytes"}`).

## DcmnormViewer.start (as built), autostart

`src/start.js` is a classic script loaded after viewer-main.js; it has a `module.exports` guard.

`DcmnormViewer.start({provider?, sink?, plugins?, branding?})` returns a `Promise<session>`. The session has:
- `close(): Promise<void>` (idempotent);
- `opened: Promise<{studyUid}>`, which rejects with an `AbortError` if the session is closed first;
- `supported: boolean`.

Behaviour:
- **Provider.** Without one, the open screen shows. With one, the shell reads it straight away and the pick screen is
  hidden.
- **Branding** goes through `DVBranding.applyBranding`.
- **Plugins.**
  - `DcmnormViewer.PLUGINS` lists `protocolStore`, `registrationStore`, `reporting` and `identity`.
  - `viewer-main.js`'s `studySourceCan(name)` returns `DcmnormViewer.can(name)` for those names.
  - A given `protocolStore` replaces `DVHangingProtocols.createStore()`.
  - `sink` is kept for the write path (`DcmnormViewer.sink()`); nothing uses it yet.
- **One session at a time.** `start()` rejects while a session is running ("already started").
  `DcmnormViewer.session` returns the running session or null.
- **Unsupported browser.** If WebGL 2, Worker or WebAssembly is missing (feature detection), the new
  `#local-start-unsupported` alert names what is missing and nothing is started. There is no console error.
- **`close()`**:
  - calls `DVLocalShell.open(...)`'s `close()`, which removes every listener the shell added (tracked) and closes a
    source still being read;
  - calls the `teardown()` that `startViewer(source, studyUid)` now returns: it closes the source (decode pool
    terminated), removes viewer-main's window `beforeunload`/`pagehide` listeners and calls `viewportGrid.destroy()`.
- **Open... (top bar).** `session.close()`, then reload (`onOpenAgain`).
- **Autostart.** `DcmnormViewer.start()` runs on jQuery ready, after viewer-main's own ready handler, unless
  `data-dv-autostart="false"` is on `<html>` or `<body>`, or `window.DV_AUTOSTART = false` is set before then.
  `$(document).ready` no longer calls the shell.
  - This is documented in start.js's header, the page comment and the README ("Starting the viewer").
- **Debug counter.** `window.__dvDecodePool.liveWorkers`: decode-pool.js increments it per created worker and decrements
  it per worker on `terminate()` (terminate is now idempotent).
- **Shell API.** `DVLocalShell.open(opts)` returns `{opened, close}`, and `start(opts)` is kept as `open(opts).opened`.
  The pickers, drop zone and launch queue build providers through `DVProviders.providerFor`.

## Tests, TDD

- RED for `test/providers.test.js` (7 tests): every test failed with "Cannot find module .../providers/index.js".
  - Tests: `FileListProvider lists picked files with paths` (Node `File`s with `webkitRelativePath` shimmed; plus the
    `paths` option); list honours an aborted signal; `toSyncSource(bytes) reads ranges`; unknown or unopened readables
    are refused; `readRange` covers all kinds; `zip provider lists entries` (a stored-method zip from `zipBytes`; the OS
    file is skipped and counted in `notes`); `providerFor` picks the right provider.
  - GREEN after the providers were written.
- RED for the spec additions: all 3 failed (missing `#local-start-unsupported` / `DcmnormViewer` / `__dvDecodePool`).
  - `unsupported browser`: an init script deletes `WebGL2RenderingContext`. The start screen shows the WebGL 2 message,
    the pickers are hidden, and there is no console error.
  - `second open resets`: open alpha, record `liveWorkers` (> 0), click Open..., open "both", choose BRAVO. The study
    list is BRAVO's ("CT HEAD SYNTHETIC", no A1 thumbnails) and `liveWorkers` equals the first count.
    - Because Open... reloads, an init-script `pagehide` hook writes the count left at unload to sessionStorage, and the
      test asserts it is `"0"`, i.e. the old pool was terminated before the page went away.
    - Mutation check: with `close()` removed from Open..., the test fails (Expected "0", Received "4").
  - `a host starts the viewer on its own provider and closes it` (added beyond the brief, to cover the host path):
    `DV_AUTOSTART = false` leaves the session null and no workers running. `start({provider: new
    DVProviders.FileListProvider(files), branding})` opens the study with no pick screen and sets the title. A second
    `start` is refused. `close()` brings `liveWorkers` to 0 and `session` to null.
  - GREEN after start.js.
- Final: `npm test` 67/67 (60 + 7), `npm run test:ui` 10/10 (7 + 3).

## PORTED_FROM.md

- `SBStudySource` is now `DVStudySource`.
- New "Layout map (Task 6)" section maps each SafeBridge path to its path here. It also lists the code edits the moves
  forced and how to port SafeBridge changes that touch `blob` / `collect` / `local-shell.start`.
- The "Keeping up" procedure now points at the map.

## Concerns

1. **close() is not a full in-page teardown.** It closes the shell, the source/pool, viewer-main's own window listeners
   and the panes. It does not remove the document/window listeners that other UI modules (key images, findings, hanging
   controller, toolbar, ...) installed when they were set up. So a page is not reusable for a second `start()` after
   `close()`, and Open... reloads (as it did before). Making every UI module disposable is larger than this task. This
   is documented in viewer-main's `startViewer` comment.
2. **The `opfs` WorkerReadable path is not exercised in a browser test.** There is no OpfsProvider here (spec: SafeBridge
   implements it). Only its refusal path is unit-tested.
3. **Archive entries are `{kind:"file"}` readables (Blob slices or in-memory Blobs), not `{kind:"bytes"}`.** That avoids
   copies; `bytes` is supported and tested but no built-in provider produces it.
4. **The service worker template (`app/sw.js`, scope `app/`) would need its build to precache `../src/...` URLs.** There
   is no build here (it is never registered: the meta tag is empty), so nothing breaks today.
5. **The UI test server now serves all of `viewer/`** (including `test/` and `node_modules/`). This is test-only.
6. **Long comment lines.** A few new lines run a little over the 120-column comment wrap used elsewhere; the existing
   code already has many long code lines.

## Fix round 1 (commit `872e0b9`)

Finding (Important 1): when a host called `DcmnormViewer.start({provider})` and the provider failed, `session.opened`
never settled.

### What changed

- `src/viewer/open-shell.js`:
  - `fail(error, text, code)` and the "No study of this patient could be opened" branch of `opened()` now call
    `hostFailed(code, error, message)`.
  - When the shell was given `opts.provider`, `hostFailed` rejects `opened`. The rejection is an Error carrying a
    `code`: `"DV_NO_STUDIES"` when nothing could be opened, or `"DV_PROVIDER_FAILED"` when `list()`, `readable()`,
    source creation or reading failed. In the second case `cause` holds the original error.
  - The page still shows the message, and the pickers stay hidden.
  - The user-picker path (no provider) is unchanged: it shows the message and the pickers again, and `opened` keeps
    waiting for a pick that succeeds.
- `src/start.js`:
  - The contract comment now documents both paths.
  - The session stays current until `close()`.
  - The session's own catch does not `console.error` these coded rejections, because the host handles them and the page
    already says why.
- Spec additions:
  - A new "nodicom" fixture folder.
  - `a host's provider with no DICOM: opened rejects with DV_NO_STUDIES`. It also checks the message is shown, the
    pickers are hidden, the session stays current, and `close()` leaves 0 live workers.
  - `a host's provider whose list() throws: opened rejects with DV_PROVIDER_FAILED and the cause`.

### Commands and output

- RED: with the fix stashed,
  `npx playwright test test/ui/local-viewer.spec.js -g "opened rejects" --timeout 15000` gave `2 failed`. Both timed
  out because `opened` never settled.
- `npm test` gave `# pass 67`, `# fail 0`.
- `npx playwright test test/ui/local-viewer.spec.js -g "opened rejects"` gave `2 passed (1.7s)`.
- `npm run test:ui` gave `12 passed (8.9s)`.
