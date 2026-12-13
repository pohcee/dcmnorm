# dcmnorm Viewer, phases 1-2: scaffold and port — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `viewer/` package in dcmnorm that runs SafeBridge's local viewer, genericised (no SafeBridge names, server
code or branding), behind the read seam, with its tests green and the site staged for GitHub Pages.

**Architecture:**
- First import the SafeBridge local viewer verbatim, with its relative layout kept, so it runs and its tests pass
  unchanged.
- Then, task by task, delete the server-only modules, rebrand, rename `SB*`→`DV*`, restructure into the spec's layout
  behind `DcmnormViewer.start(...)` with providers, and stage the site.
- Every task keeps the Playwright local-viewer spec green.

**Tech Stack:** plain ES modules + classic scripts (no bundler), dcmnorm-wasm 0.26.0 (built from `bindings/wasm`),
Node 22 `node --test`, `@playwright/test` 1.64.1 (Chromium), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-11-browser-viewer-design.md` (sections 5.1, 5.4, 9, 10, 11 phases 1-2, 13).
SafeBridge source: `~/code/safebridge` at commit `b7e3ed3dd339` (paths below written `SB:` = `src/web/sb-website/`).

## Global Constraints

- Licence: everything under `viewer/` is Apache-2.0. Third-party licences (Bootstrap, jQuery, Font Awesome, pdf.js) stay
  beside their packages and are listed in `viewer/NOTICE`.
- No request may leave the page's origin. The ported Playwright check stays on for every test.
- No `SafeBridge` / `safebridge` / `sb-logo` / `SB_MEASURE`-as-writer anywhere under `viewer/` except lines marked
  `// compat: SafeBridge` (read-compatibility). Enforced by a test from Task 4 on.
- `viewer/package.json` version equals the workspace version (`Cargo.toml` `[workspace.package] version`, today `0.26.0`).
  The vendored wasm is the one built from `bindings/wasm`, with the same version.
- Keep the `StudySource` action contract and its capability-gated remote paths (lossy-first, `mprReformat`, `movie`,
  `warm`, `textureFirst` false). Do not port `render-socket.js` / `render-bulk-http.js`.
- "Not for diagnostic use" stays visible on the page.
- Chromium is the supported test browser. Firefox/Safari must not break page load (feature detection, not UA checks).

## Review Focus

1. **Stale SafeBridge state:** `sb-*` localStorage keys from SafeBridge's viewer on the same origin are migrated once to
   `dv-*` and never overwritten. Test in Task 5.
2. **SafeBridge-made objects** (GSPS with creator `SAFEBRIDGE` / ContentLabel `SB_MEASURE`, KOS) still display after the
   renames. Test in Task 5.
3. **No WebGL2 or no module workers:** the start screen says the browser isn't supported instead of a blank page or a
   console error loop. Test in Task 6.
4. **A second open:** picking files again after a study is open resets state (no mixed studies, no leaked workers).
   Test in Task 6.
5. **A path the deleted modules used to own** (the reading bar, report panel, notes, Save Movie) doesn't leave a dead
   button or a console error when clicked. Test in Task 3.

---

### Task 1: Scaffold `viewer/`, the wasm sync and the benchmark harness

**Files:**
- Create: `viewer/package.json`, `viewer/.gitignore`, `viewer/README.md`, `viewer/NOTICE`
- Create: `viewer/scripts/sync-wasm.mjs`
- Create: `viewer/test/package.test.js`
- Move/clean: `viewer/bench/*` (committed raw in `96a58c7`) → `viewer/bench/{index.html,main.js,worker.js,run.mjs,followup.mjs,make_tomo.py,fetch-slides.sh,README.md,results/2026-12-11-*.json}`

**Interfaces:**
- Produces: `npm run sync-wasm` → `viewer/app/vendor/dcmnorm-wasm/{dcmnorm_wasm.js,dcmnorm_wasm_bg.wasm,dcmnorm_wasm.d.ts,LICENSE,VERSION}`
  (gitignored, copied from `bindings/wasm/pkg/`; fails if `pkg/` is missing or its `package.json` version ≠ workspace).
  `npm test` → `node --test test/`. `npm run test:ui` → `playwright test`.

- [ ] **Step 1: Failing test** `viewer/test/package.test.js`:
  - `package version matches workspace`: read `../Cargo.toml`, match `/^\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m`,
    and assert it equals `package.json` `version`.
  - `vendored wasm matches workspace`: `app/vendor/dcmnorm-wasm/VERSION` trimmed equals the workspace version.
- [ ] **Step 2:** Run `cd viewer && node --test test/`. Expected: FAIL (no package.json).
- [ ] **Step 3:** Write `package.json`:
  - name `dcmnorm-viewer`, version `0.26.0`, license `Apache-2.0`, `"type": "commonjs"`;
  - scripts `sync-wasm`, `test`, `test:ui`, `bench`;
  - devDependencies `@playwright/test` `1.64.1`;
  - `files: ["app/", "src/", "NOTICE", "README.md"]`.

  Write `sync-wasm.mjs` (copy plus a version check, writing `VERSION`). `.gitignore`: `node_modules/`,
  `app/vendor/dcmnorm-wasm/`, `dist/`, `bench/out/`.
- [ ] **Step 4: Bench cleanup.**
  - Paths come from env, not constants: `BENCH_DATA` (default `viewer/bench/data`), `BENCH_OUT` (default `viewer/bench/out`).
  - `run.mjs` serves `viewer/bench/` and reads wasm from `app/vendor/dcmnorm-wasm/`.
  - `fetch-slides.sh` downloads 3DHISTECH-1, 3DHISTECH-2 and CMU-1-JP2K-RCT-v2 from
    `https://openslide.cs.cmu.edu/download/openslide-testdata/DICOM/` into separate directories, verifies the sha256s
    (copy them from the spec run: `f7306843…`, `e42d1260…`, `7e919f6b…`, in full) and unzips.
  - `make_tomo.py` writes into `BENCH_DATA/tomo/` and runs the three `dcmnorm --transfer-syntax` transcodes.
  - Rename `run2.mjs` → `followup.mjs`, and the result JSON files to `results/2026-12-11-full.json` / `-followup.json`.
  - `run.mjs --smoke`: uses only `test/files/wsi.dcm` and `test/files/ct.dcm`, skips eviction and OPFS, and exits non-zero
    unless every stage returns finite numbers (CI uses it, Task 7).
  - README: what each stage measures and how to run it, cold-cache eviction included.
- [ ] **Step 5:** Run `bindings/wasm/build.sh && cd viewer && npm ci && npm run sync-wasm && node --test test/`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(viewer): scaffold dcmnorm-viewer package, wasm sync and benchmark harness`.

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

### Task 4: Rebrand to dcmnorm Viewer

**Files:**
- Modify:
  - `app/local/index.html`: title `dcmnorm Viewer`, logo, help link → `https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md`.
  - `app/local/manifest.webmanifest`: name `dcmnorm Viewer`, short_name `dcmnorm`, icons.
  - `app/css/brand.css` → `app/css/dv-brand.css`.
  - Strings: `viewport-controller.js` ("can't play"), `local-shell.js` (disc label), `viewer-main.js` (support tooltip).
- Create: `app/img/dv-logo.svg`, plus icons derived from `bindings/wasm/demo/favicon.png` (192 and 512 PNG).
- Create: `viewer/src/branding.js`, defaults `{ name: "dcmnorm Viewer", logoUrl, helpUrl, notice: "Not for diagnostic use" }`,
  applied at startup to `[data-dv-brand=name|logo|help|notice]` elements.
- Test: `viewer/test/branding.test.js`.

**Interfaces:**
- Produces: `applyBranding(doc: Document, branding: Partial<Branding>): void`, the default `Branding` object.

- [ ] **Step 1: Failing test** `no SafeBridge names`: walk `viewer/app` and `viewer/src` text files
  (`.js .html .css .json .webmanifest`, excluding `vendor/`). Every line matching `/safebridge|sb-logo|view\.safebridge/i`
  must contain `compat: SafeBridge`. Also `applyBranding sets name/notice`, on a JSDOM-free minimal fake document
  (objects with `textContent`/`setAttribute`).
- [ ] **Step 2:** Run; FAIL (many hits).
- [ ] **Step 3:** Rebrand. Comments that only described SafeBridge history are rewritten or removed; ticket numbers
  (`#1513`) are removed.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The spec also checks that `document.title` is `dcmnorm Viewer` and
  that "Not for diagnostic use" is visible.
- [ ] **Step 5: Commit** `feat(viewer): dcmnorm Viewer branding`.

### Task 5: Rename `SB*` → `DV*`, with localStorage migration and read compatibility

**Files:**
- Modify: every file under `app/` (globals `SB*` → `DV*`, CSS classes and ids `sb-` → `dv-`, `localStorage` keys `sb-*` → `dv-*`).
- Create: `app/js/viewer/storage-migrate.js`: `migrateLocalStorage(storage = localStorage): string[]` copies each `sb-*`
  key to `dv-*` only when the `dv-*` key is absent, sets `dv-migrated-v1`, and returns the migrated keys. It runs once
  before anything reads storage (first script after `local-mode.js`).
- Modify:
  - `measurement-save.js`, `study-store.js`, `dicom-common`-style constants: private creator lookup
    `findPrivateBlock(elements, group 0x0099, creators: ["DCMNORM VIEWER", "SAFEBRIDGE"])`, replacing the hard-coded
    `00992010` / `00992011`.
  - ContentLabel accepted: `DV_MEASURE` and `SB_MEASURE` (compat).
- Test: `viewer/test/rename.test.js`, `viewer/test/compat.test.js`.

**Interfaces:**
- Produces: `findPrivateBlock(dataset, group, creators) -> number | null` (the block byte, e.g. `0x20`), exported from
  `app/js/viewer/private-tags.js` (classic script + `module.exports` guard, as `study-source.js` does).

- [ ] **Step 1: Failing tests:**
  - `rename.test.js` `no SB identifiers`: no `/\bSB[A-Z][A-Za-z]+\b|["'.#]sb-/` outside `compat: SafeBridge` lines.
  - `migrateLocalStorage copies once`: a Map-backed storage with `sb-hanging-protocols:local = "x"` and
    `dv-hanging-protocols:local = "y"` keeps `"y"`, and migrates the others. A second call returns `[]`.
  - `compat.test.js` `SafeBridge GSPS still recognised`: build, with `writeJson`, a GSPS whose `(0099,0010)` = `SAFEBRIDGE`
    and whose `(0099,1010)` holds a record JSON `{v:1, by:"x", records:[…]}`. `recordsFromMetadata` returns its records.
    The same holds with creator `DCMNORM VIEWER` at block `0x20`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Apply the renames: mechanical, by script, then review the diff. Add migration and private-block lookup.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The spec adds a test that `localStorage` seeded with
  `sb-hanging-protocols:local` before load lists that protocol in the hanging dialog.
- [ ] **Step 5: Commit** `refactor(viewer): DV namespace, storage migration, creator-based private tags`.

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

### Task 7: Site build, PWA, CI and Pages staging

**Files:**
- Create: `viewer/scripts/build-site.mjs`, a port of `SB:scripts/build-local-viewer.mjs` minus the generated-page note
  checks.
  - Output: `viewer/dist/site/{index.html, manifest.webmanifest, sw.js, app-<hash>/...}`, where `<hash>` is the content
    hash of the closure.
  - Deterministic.
- Create: `viewer/app/sw.js` (from `SB:local/sw.js`, `__DV_BUILD__` / `__DV_PRECACHE__` placeholders).
- Modify: `.github/workflows/release.yml` `build-wasm` "Stage static demo site". After staging the Playground: `npm ci`,
  `npm run sync-wasm`, `node scripts/build-site.mjs --out ../_site/viewer` (run in `viewer/`).
- Modify: `.github/workflows/lint.yml`: add a `viewer` job on ubuntu-24.04:
  - build wasm with `bindings/wasm/build.sh`, caching the cargo target;
  - `npm ci`, `npm run sync-wasm`, `npm test`;
  - `npx playwright install --with-deps chromium`, `npm run test:ui`;
  - `node bench/run.mjs --smoke` (bench smoke on `test/files/wsi.dcm` + `test/files/ct.dcm`, asserting only that every
    stage returns numbers).
- Test: `viewer/test/site-build.test.js`.

**Interfaces:**
- Produces: `buildSite({ out }): { hash, files }`, exported from `build-site.mjs`.

- [ ] **Step 1: Failing test** `site-build.test.js`:
  - `build is deterministic`: two builds into temp dirs give byte-identical trees.
  - `precache lists every app file`: `sw.js` PRECACHE equals `["index.html", "manifest.webmanifest", ...files]`.
  - `no absolute URLs`: no `src`/`href` in `index.html` starts with `/` or `http`.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement `build-site.mjs` and `sw.js`; edit the workflows.
- [ ] **Step 4:** `npm test` PASS. Then `npx serve`-free check: `node scripts/build-site.mjs --out /tmp/dvsite`, and the
  Playwright spec runs once against `DV_UITEST_WEB` pointed at the built site
  (`DV_UITEST_SITE=/tmp/dvsite npm run test:ui`). PASS.
- [ ] **Step 5: Commit** `ci(viewer): site build, PWA, CI job and Pages staging under /viewer/`.

---

Phases 3-6 (wasm frame APIs, WSI, write path, Playground) get their own plans, written when this one lands, against the
code as it then stands.
