# Final-review fixes: viewer phases 1-2 (195e2ed..b6bcda4, branch viewer/design, not pushed)

Every Important item (1-4) and every ledger line triaged "fix before merge" is fixed. That is Minor #5, Minor #6, the
multi-window record, and the hash item that became Important #1. The controller's spec rulings are applied.

## Per item

1. **Site build hash (Important #1)**
   - What changed: `scripts/build-site.mjs`. The hash now covers the closure plus:
     - `app/index.html`
     - `app/manifest.webmanifest`
     - the `app/sw.js` template
     - build-site.mjs's own bytes, used in place of a BUILD_FORMAT constant
   - Also: `buildSite({root})` can build a temporary copy.
   - Test: `test/site-build.test.js` "a change to only index.html, the manifest or the sw.js template changes the build".
     Each edit, made to a temporary copy, gives a new hash and a different `sw.js`. It failed before the fix.
   - Commit: accb271.

2. **NOTICE / LICENSE (Important #2)**
   - What changed: `viewer/NOTICE` lists every vendored package, with its version, licence and the licence files it ships:
     - dcmnorm-wasm (Apache-2.0)
     - jQuery 2.1.3 (MIT)
     - Bootstrap 3.3.6, including the Glyphicons font (MIT)
     - Font Awesome Free 5.0.6 (CC BY 4.0 / OFL 1.1 / MIT)
     - pdf.js 5.7.284 (Apache-2.0), with the components it bundles:
       - ICC profile: CC0
       - Foxit fonts: BSD-3
       - Liberation fonts: OFL
       - JBIG2: BSD-3 and Apache
       - OpenJPEG: BSD-2
       - qcms: MIT / BSD-2
       - QuickJS: MIT; pdf.js ships no licence file for it, so NOTICE says so.
   - `viewer/LICENSE` is a copy of the repo LICENSE, and `package.json` `files` now includes `LICENSE`.
   - `npm pack --dry-run` lists LICENSE, NOTICE and every vendored licence file (140 files).
   - Test: `test/package.test.js`. It checks that:
     - NOTICE names each `app/vendor/<pkg>/` and every licence file in it;
     - `viewer/LICENSE` matches `../LICENSE`;
     - `files` includes LICENSE and NOTICE;
     - there is no `../LICENSE` reference.
   - Commit: 07b6ecc.

3. **Host StudySource (Important #3)**
   - What changed: `DcmnormViewer.start({ source, studyUid? })`. `source` is either a StudySource instance (it has
     `wsRequest`) or `{kind, options}`, which goes through `DVStudySource.create`.
   - It runs through the same session and the open shell: `open-shell.js` takes `source`.
     - Its optional `ready` is awaited. A rejection, or a factory that throws, gives `DV_PROVIDER_FAILED` with the cause.
     - A `ready` with `{patients}` uses the patient chooser. Otherwise `studyUid` is opened (default: the newest of
       `source.studies()`; none gives `DV_NO_STUDIES`).
     - Plugins (including protocolStore), sink, branding and `close()` all apply.
   - These reject `start()` with a TypeError:
     - `provider` and `source` given together;
     - a bad shape;
     - an unregistered kind.
   - Source `close`/`on` are optional (guarded). A failure message says "The study could not be opened" for a source.
   - Headers updated in start.js, open-shell.js, viewer-main.js and study-source.js.
   - Tests: two Playwright specs in `test/ui/local-viewer.spec.js`. They load `test/fake-remote-source.js` through
     `addInitScript` (the page's CSP forbids inline script) and register it as kind "remote" over a WasmSource.
     - Spec 1 checks that:
       - the study opens (`opened` is `{studyUid}`, thumbnails show);
       - branding is applied;
       - `can("protocolStore")` is true and the host store's `load` is called;
       - the fake receives `studies.render`, so the remote paths are used;
       - `close()` leaves 0 live workers and `session` null.
     - Spec 2 checks:
       - the provider+source TypeError;
       - the unknown-kind TypeError;
       - that a `ready` rejection gives `DV_PROVIDER_FAILED` with its cause, and the pickers stay hidden.
   - Commit: 57424fd.

4. **Module-worker detection (Important #4)**
   - What changed: `missingFeatures` adds "module workers". It uses the standard probe: an empty `blob:` worker whose
     options object has a `get type()` getter, then terminate and revoke.
   - Review Focus 3 names only "No WebGL2 or no module workers". WebAssembly and Worker were already checked.
   - Test: Playwright "unsupported browser: no module workers". `addInitScript` replaces `Worker` with one that ignores its
     options. The unsupported screen shows "module workers", the pickers are hidden, and `supported` is false.
   - Commit: 174e9f3.

5. **"Save registration to study" (ledger, Minor #5)**
   - What changed: the item is offered only when the store can write a REG: a host's `registrationStore` plugin, or an
     `api` passed to `PaneRegistration`.
   - The `registrationStore` plugin is now the store actually used. Before, `can()` said true but the memory store was
     used anyway.
   - The start.js header documents the methods of both the protocolStore and registrationStore plugins. That also
     covers Minor #15.
   - Test: `test/registration-save.test.js` (3 cases: memory store hidden, plugin shown and used, api shown).
   - Commit: a5eb0f7.

6. **Help link (ledger, Minor #6)**
   - What changed: the link already pointed at `https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md`. That URL
     matches Cargo.toml's `repository`, and the Pages site stages only `/viewer/`, so the URL is kept. The missing file
     `docs/viewer.md` is now created. It covers:
     - what the viewer is;
     - how to run it locally, and the built site;
     - browser requirements;
     - the host API: `start({provider|source, studyUid, sink, plugins, branding})`, session and plugins;
     - autostart opt-out;
     - an error table (TypeError, already started, DV_NO_STUDIES, DV_PROVIDER_FAILED, AbortError, unsupported);
     - SafeBridge compat notes (reads SB_MEASURE/SAFEBRIDGE and KOS; SafeBridge does not read DV_MEASURE until phase 5;
       sb-* to dv-* storage copy; remote source via `start({source})`; no SB_DISC);
     - current limits.
   - `viewer/README.md` links to it.
   - Test: `test/branding.test.js`. It checks that the help URL is the repo URL from Cargo.toml + `/blob/main/`, that the
     file exists, and that the markup has the same href.
   - Commit: 6b52438.

7. **Multi-window deferral (ledger)**
   - What changed: a paragraph in `viewer/PORTED_FROM.md` ("Removed after import"). It records:
     - why multi-window is gone;
     - that nothing that worked before was lost;
     - that `surface-manager.js` / `toolbar-mirror.js` are kept and gated on `window.DVReadingStation`;
     - that a generic station is for a later phase.
   - Commit: 6b52438.

8. **Spec edits (controller rulings)**, in `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`:
   - §13: the claim "so today's SafeBridge reads them" is corrected. SafeBridge accepts only `SB_MEASURE`. Phase 5 adds
     `DV_MEASURE` / `DCMNORM VIEWER` acceptance to SafeBridge's reader when porting back.
   - DirectorySink UID sanitising: UID path segments are `[0-9.]` only, never `.`/`..`. Any other metadata-derived name
     is sanitised the same way. Anything else is rejected, not rewritten.
     - Placement: the ruling said §5.2, but DirectorySink is described in §5.3 (Write seam), and §5.2 is the decode
       path. The bullet went under DirectorySink in §5.3.
   - §5.1: the `WorkerReadable` `file` variant is now `File | Blob` and covers archive entries (Blob slices). `bytes` is
     a host's small in-memory readable, cloned per decode job, which also covers Minor #13's documentation. A bullet
     says archive entries are `{kind:"file"}` Blob slices, not `bytes`.
   - Commit: 5eb3fa9.

**Minor one-liners in files already touched** (b6bcda4, plus the two noted above):
- Stale references in open-shell.js, study-source.js and local-viewer.spec.js:
  - `docs/local-viewer.md` → `docs/viewer.md`, or the spec;
  - `scripts/build-local-viewer.mjs` → `build-site.mjs`;
  - `src/web/sb-website/...` → `test/fixtures.mjs`.
- Minor #15 (plugin methods documented): done in a5eb0f7.
- Minor #13 (bytes readable cloned per job): documented in the spec and docs/viewer.md, not in worker-readable.js.

## Suites (run after the last code change, before the final commit b6bcda4; that commit changed only comments)

- `npm run sync-wasm && npm test`: 76 tests, 76 pass, 0 fail. That is 70 before, plus:
  - 1 site-build test;
  - 1 package test;
  - 3 registration-save tests;
  - 1 branding test.
- `npm run test:ui`: 15 passed (12 before, plus 2 host-source specs and 1 module-worker spec).
- `node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui`: 15 passed (build 79707f569a85,
  132 files).

## Not fixed, and why

These are outside "Important + fix-before-merge + one-liners in touched files":
- **Minor #7** (`sb:findings-changed` / `sb:study-unreadable` → `dv:`): it spans key-images.js, findings-panel.js and
  study-store.js, which this fix did not touch, and also needs a rename-test change.
- **Minor #8, remaining**: app/sw.js's `docs/local-viewer.md`, and the citations in measurements.js, wasm-source.js and
  hanging-protocol.js.
- **Minor #9**: dead disc and station code.
- **Minor #10**: DVHooks guard and coalescing.
- **Minor #11**: storage-migrate allow-list.
- **Minor #12**: archive spool cap. It is noted as a limit in docs/viewer.md.
- **Minor #14**: `start({onOpenAgain})`. It is noted as a limit in docs/viewer.md.
- **Minor #16**: CI path filter.

## Concerns

- `start({source})` reuses the open shell, so a host source shows the start screen's "Opening the study..." progress
  until it is ready, then the viewer.
- A remote source with no `ready` and no `studies()` must be given a `studyUid`. Without one, `opened` rejects with
  `DV_NO_STUDIES`.
