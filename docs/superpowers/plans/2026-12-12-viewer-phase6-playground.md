# dcmnorm Viewer, phase 6: the Playground, cross-links and docs — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Today's wasm demo becomes the "dcmnorm Playground" (toolkit tabs and a single-frame preview, no cine/WSI/MPR
viewing), linked both ways with the Viewer, which can open the Playground's files; with a Playwright smoke for both and
the docs and READMEs updated.

**Architecture:**
- `bindings/wasm/demo` is renamed `bindings/wasm/playground`; everything that names "demo" follows. The Pages root stays
  the Playground, `/viewer/` stays the Viewer.
- "Open in dcmnorm Viewer" hands the files over without storing them: the Playground opens `viewer/#handoff=opener`,
  the Viewer (same origin) tells its opener it is ready, and the opener `postMessage`s the `File` objects. The Viewer
  then starts on a `FileListProvider`. No IndexedDB, no URL payload.
- One staging script builds the Pages layout (`_site/`) for both `release.yml` and the Playwright suite, so the suite
  tests what is deployed.

**Tech Stack:** plain static ES modules (no bundler), dcmnorm-wasm 0.26.0, Node 22 `node --test`, `@playwright/test`
1.64.1 (Chromium, installed in `viewer/`), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-11-browser-viewer-design.md` (section 9 core; sections 1, 2, 11 phase 6, 12).
Independent of phases 3-5: this phase touches no decode, WSI or write-path code. It adds one classic script and one
branding field to the Viewer and nothing else there.

## Global Constraints

- "Two demos: **dcmnorm Viewer** (this) and **dcmnorm Playground** (today's demo, refocused on the toolkit)" (spec 2).
- Playground keeps: tags/JSON, edit/anonymize, transcode, transfer syntaxes, usage, and a single-frame render preview.
  It drops the cine, MPR and WSI renderers, replaced by "Open in dcmnorm Viewer", which passes the same files (spec 9).
- The two link to each other (spec 9). The Pages root stays the Playground; the Viewer stays at
  `https://pohcee.github.io/dcmnorm/viewer/`.
- No request leaves the page's origin, in either page. The Viewer's Playwright fixture (`viewer/test/ui/fixtures.js`)
  fails on console errors and off-origin requests; the Playground suite reuses it. A cross-link is an `<a href>`, not a
  request.
- The Viewer's CSP (`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; ...`) stays: no inline script or style
  is added to `viewer/app/index.html`.
- No SafeBridge name in `viewer/` (enforced by `viewer/test/rename.test.js`). A host such as SafeBridge must be able to
  drop the Playground link through branding.
- "Not for diagnostic use" stays visible in the Viewer.
- Anything saying "demo" for this site is renamed "Playground"; `bindings/wasm/test/smoke.mjs` file names
  (`cine_demo.dcm`, `mpr_volume_demo.dcm`) are sample file names and stay.
- Every task ends green: `cargo test` untouched, `cd viewer && npm test`, `npm run test:ui`,
  and (from Task 6) `npm run test:playground`.

## Review Focus

1. **A foreign window must not be able to feed the Viewer files.** The Viewer accepts the handoff only when its
   `window.opener` is non-null, the message's `source` is that opener, and `origin` equals its own. Pinned by a Node
   test in Task 2 and a Playwright test in Task 6.
2. **Opener closed, popup blocked or message never arrives.** The Viewer must fall back to its normal open screen after
   10 s, with no console error; the Playground must show a message (not throw) when `window.open` returns `null`.
   Tasks 2 and 4.
3. **`#handoff=opener` opened without an opener** (bookmarked, shared, reloaded). The Viewer shows the open screen at
   once, and the hash is cleared so a reload does not wait. Task 2.
4. **Playground with a mix of valid and invalid files, or a file with no pixel data (SR/PDF).** Valid ones load, invalid
   are reported, "Open in Viewer" is offered with the valid files only, and the preview says "no image pixel data".
   Task 3.
5. **Local development still works.** `npm run playground` (repo root served) finds the wasm package, the samples and the
   Viewer at their source paths; the Pages layout finds them at `./pkg/`, `./samples/`, `./viewer/`. Tasks 3, 4 and 5.
6. **A stale cached `index.html` with a new `app.js`** (or the reverse) on Pages. The `?v=<sha>` stamping of `style.css`
   and `app.js` is kept, now done by the staging script and tested. Task 5.

## File Structure

- Rename: `bindings/wasm/demo/` -> `bindings/wasm/playground/` (`index.html`, `app.js`, `style.css`, `favicon.png`,
  `og-image.png`, `samples/`). `app.js` shrinks from 1644 lines to roughly 700.
- Create: `viewer/src/handoff.js` (Viewer side of the handoff; classic script, Node-testable).
- Create: `viewer/scripts/stage-pages.mjs` (the Pages layout).
- Create: `viewer/test/handoff.test.js`, `viewer/test/stage-pages.test.js`, `viewer/test/playground/server.js`,
  `viewer/test/playground/playground.spec.js`, `viewer/playwright.playground.config.js`.
- Modify: `viewer/app/index.html`, `viewer/src/viewer/branding.js`, `viewer/package.json`,
  `.github/workflows/release.yml`, `.github/workflows/lint.yml`, `bindings/wasm/package.json`,
  `bindings/wasm/test/smoke.mjs`, `docs/viewer.md`, `docs/releasing.md`, `docs/building.md`, `README.md`,
  `bindings/wasm/README.md`, `viewer/README.md`.

## The handoff protocol (shared by Tasks 2, 4, 6 and the docs)

- URL: the Viewer page opened with hash `#handoff=opener`.
- Viewer to opener: `{ type: "dcmnorm:handoff-ready" }`, `targetOrigin = location.origin`.
- Opener to Viewer: `{ type: "dcmnorm:handoff-files", files: File[] }`, `targetOrigin = location.origin`.
  `File`s structured-clone by reference to their blob, so a multi-GB file is not copied.
- Both sides check `event.origin === location.origin` and `event.source` (the opener for the Viewer, the opened window
  for the Playground).
- After a handoff (or fallback) the Viewer does `history.replaceState(null, "", location.pathname + location.search)`.

---

### Task 1: Rename the demo to the Playground (mechanical)

**Files:**
- Rename: `bindings/wasm/demo` -> `bindings/wasm/playground` (`git mv`)
- Modify: `bindings/wasm/playground/index.html`, `bindings/wasm/playground/app.js` (header comment only),
  `bindings/wasm/package.json`, `bindings/wasm/test/smoke.mjs`, `.github/workflows/release.yml`,
  `docs/releasing.md`, `docs/building.md`, `README.md`, `bindings/wasm/README.md`
- Test: `viewer/test/rename.test.js` (extend), `bindings/wasm/test/smoke.mjs`

**Interfaces:**
- Produces: the directory `bindings/wasm/playground/` and the npm script `playground` in `bindings/wasm/package.json`
  (`python3 -m http.server 8080 --directory ../..`; page at `http://localhost:8080/bindings/wasm/playground/`). Later
  tasks use these paths. The old `demo` script is removed, not aliased.
- Produces: workflow job id `deploy-wasm-playground`, step names "Stage static Playground site for GitHub Pages" and
  "Deploy WASM Playground site to GitHub Pages", `build-wasm` job name "WebAssembly (dcmnorm-wasm & Playground site)".

- [ ] **Step 1: Write the failing test.** In `viewer/test/rename.test.js` add `test("no demo-named paths remain for the
  Playground")`: assert `bindings/wasm/demo` does not exist, `bindings/wasm/playground/index.html` does, and a recursive
  grep (fs walk, skipping `node_modules`, `.git`, `pkg`, `target`, `docs/superpowers`, `viewer/bench/results`) of
  `bindings/wasm/package.json`, `bindings/wasm/README.md`, `README.md`, `docs/*.md`, `.github/workflows/*.yml` finds no
  match of `/bindings\/wasm\/demo|wasm demo|WASM demo|demo site|Live demo|live demo|npm run demo/`.
- [ ] **Step 2: Run it.** `cd viewer && node --test test/rename.test.js`. Expected: FAIL (directory still exists).
- [ ] **Step 3: Rename and sweep.**
  - `git mv bindings/wasm/demo bindings/wasm/playground`.
  - `index.html`: `<title>` "dcmnorm Playground: client-side DICOM toolkit"; `og:title`/`twitter:title`
    "dcmnorm Playground: DICOM tools in your browser"; descriptions (og, twitter, meta) say "toolkit playground:
    inspect, edit, anonymize and transcode, 100% client-side, zero uploads" and mention the Viewer for full viewing;
    `<h1>` badge text "Playground" in place of "WASM"; footer "Demo Source Code" -> "Playground Source Code" and its
    URL `.../bindings/wasm/playground`; usage-tab link "WASM & Demo Source" -> "WASM & Playground Source"; usage
    section 4 title "Serving the Playground locally" and `npm run playground` with the new URL; subtitle
    "Inspect, edit, anonymize and transcode DICOM, plus a single-frame preview". `og:image` and `og-image.png` stay
    (the social card still shows what dcmnorm renders; regenerating it is out of scope, recorded in Decisions).
  - `app.js` first comment: "Playground for dcmnorm-wasm". `package.json`: replace the `demo` script by `playground`.
  - `smoke.mjs`: `demoSamplesDir` path -> `"..", "playground", "samples"` (rename the variable `playgroundSamplesDir`;
    `readDemoSample` -> `readPlaygroundSample`).
  - `release.yml`: the three names above, `cp -r bindings/wasm/playground/. _site/`, and every comment saying "demo".
    `needs:` references to the job id (grep `deploy-wasm-demo`, none other than its definition at the time of writing).
  - `README.md` (badge "Live demo" -> "Playground", line ~21 "Live demo" -> "Playground", line ~173 path and wording),
    `bindings/wasm/README.md` (lines 5, 305-317: "Local Build, Test & Playground"), `docs/releasing.md:36`,
    `docs/building.md:19`. Links to `https://pohcee.github.io/dcmnorm/` do not change.
- [ ] **Step 4: Run.** `cd viewer && node --test test/rename.test.js`, then `cd ../bindings/wasm && npm test`
  (needs `./build.sh` first if `pkg/` is stale). Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A bindings/wasm .github README.md docs viewer/test/rename.test.js` then
  `git commit -m "chore(wasm): rename the demo site to the dcmnorm Playground"`.

---

### Task 2: Viewer side of the handoff, and the Playground link in the Viewer

**Files:**
- Create: `viewer/src/handoff.js`
- Modify: `viewer/app/index.html` (script tag before `../src/start.js`; Playground link in the topbar and on the open
  screen), `viewer/src/viewer/branding.js`
- Test: `viewer/test/handoff.test.js`, `viewer/test/branding.test.js` (extend), `viewer/test/closure.test.js` passes
  unchanged

**Interfaces:**
- Consumes: `DcmnormViewer.start({provider})` (`viewer/src/start.js`), `DVProviders.FileListProvider(files)`
  (`viewer/src/core/providers/`), the protocol section above.
- Produces (CommonJS-exported and `window.DVHandoff`): 
  - `HANDOFF_HASH = "#handoff=opener"`, `READY = "dcmnorm:handoff-ready"`, `FILES = "dcmnorm:handoff-files"`,
    `TIMEOUT_MS = 10000`.
  - `wantsHandoff(win): boolean` (hash equals `HANDOFF_HASH`).
  - `acceptMessage(win, event): File[] | null` (null unless `event.source === win.opener`, `event.origin ===
    win.location.origin`, `data.type === FILES`, `Array.isArray(data.files)` and non-empty, and every entry is a `File`
    or `Blob`-with-name).
  - `run(win): Promise<"handoff" | "fallback" | "none">` (the whole flow).
- Produces: `Branding.playgroundUrl` (default `"https://pohcee.github.io/dcmnorm/"`) and the
  `[data-dv-brand=playground]` slot: `applyBranding` sets its `href`; an explicit `playgroundUrl: null` in the
  overrides hides the element (`hidden = true`). `""`/`undefined` keep the default (existing rule).

- [ ] **Step 1: Write the failing tests** (`handoff.test.js`, with a hand-made `win` object: `{opener, location:
  {origin, hash, pathname, search}, history:{replaceState}, addEventListener/removeEventListener, setTimeout}`):
  - `wantsHandoff` true only for the exact hash.
  - `acceptMessage` returns the files for a good event and `null` for each of: `source` is another window, `origin`
    differs, wrong `type`, empty `files`, a non-file entry, no `opener` (Review Focus 1).
  - `run` with a fake opener: posts `{type: READY}` with `targetOrigin === win.location.origin`; resolves `"handoff"`
    after a good message, having called `DcmnormViewer.start` once with a `provider` and having cleared the hash.
  - `run` with `opener === null` resolves `"fallback"` immediately, calls `start()` with no provider, clears the hash
    (Review Focus 3).
  - `run` with an opener that never answers resolves `"fallback"` after `TIMEOUT_MS` (fake timers via an injected
    `win.setTimeout`) (Review Focus 2).
  - `run` without the hash resolves `"none"` and does nothing.
  - `branding.test.js`: `applyBranding(doc, {playgroundUrl: null})` hides the playground link; default sets the
    absolute Pages URL; a custom URL is used.
- [ ] **Step 2: Run.** `cd viewer && node --test test/handoff.test.js test/branding.test.js`. Expected: FAIL (module
  missing).
- [ ] **Step 3: Implement `viewer/src/handoff.js`** as a classic script with the `typeof module` guard like
  `branding.js`. At load, if `wantsHandoff(window)`, set `window.DV_AUTOSTART = false` synchronously (so `start.js`
  does not autostart), then on `DOMContentLoaded` call `run(window)`. `run` posts READY to `opener`, waits for an
  accepted message or the timeout, then starts the viewer exactly once: `DcmnormViewer.start({ provider: new
  DVProviders.FileListProvider(files) })` for a handoff, `DcmnormViewer.start()` for the fallback. Failures of
  `start()` are left to `start.js`'s own page status (do not log them as console errors).
- [ ] **Step 4: Page and branding.** In `viewer/app/index.html` add `<script src="../src/handoff.js"></script>`
  immediately before the `start.js` tag, a topbar link next to Help: `<a href="https://pohcee.github.io/dcmnorm/"
  data-dv-brand="playground" target="_blank" rel="noopener noreferrer" ... title="dcmnorm Playground: inspect, edit,
  anonymize and transcode DICOM">Playground</a>`, and one line on the open screen under the pickers: "Need to inspect
  tags, edit, anonymize or transcode? Try the dcmnorm Playground." with the same slot attribute. In `branding.js` add
  the field and the `each(doc, "playground", ...)` handling described under Interfaces; update its header comment.
- [ ] **Step 5: Run.** `cd viewer && npm test && npm run test:ui`. Expected: PASS (the UI suite's off-origin check
  holds: the link is never fetched).
- [ ] **Step 6: Commit.** `git add viewer && git commit -m "feat(viewer): accept files handed over by the Playground; link to the Playground"`.

---

### Task 3: Trim the Playground to the toolkit and a single-frame preview

**Files:**
- Modify: `bindings/wasm/playground/index.html`, `bindings/wasm/playground/app.js`,
  `bindings/wasm/playground/style.css`
- Test: `bindings/wasm/test/playground-static.mjs` (new, Node, no browser), wired into `bindings/wasm/package.json`
  `test` script (`node test/smoke.mjs && node test/playground-static.mjs`)

**What is viewing and goes, and what stays (the decision, with reasons):**
- **Goes** (the Viewer does it better, with MPR, WSI pyramids, scrolling, windowing tools, many files): the Cine player
  (`initCineView`, `drawCineFrame`, `startCinePlayback`, `getCine*`, transport and keyboard handlers), the WSI full-slide
  canvas (`renderWsiFullSlide`, `applyWsiTransform`, `fitWsiToStage`, `drawWsiGridOverlay`), the MPR planes
  (`finishMprSetup`, `ensureAndRenderMpr`, `renderMprPlane`, `renderAllMprPlanes`, `drawMprCrosshair`,
  `syncCrosshairFromPlaneEvent`, `getMprReformatOpts`, preset buttons), the vector helpers `dot3 add3 sub3 scale3`, the
  mode bar (`renderer-bar`, `.mode-btn`, `updateRendererModeButtons`, `setActiveRendererMode`), the multi-file volume
  build in `setMultiFilesLoaded` (`buildVolumeFromFiles`), `state.cine/wsi/mpr`, and the matching CSS (`cine-*`,
  `wsi-*`, `mpr-*`, `viewport-hud`, `renderer-*`, `mode-*`).
- **Stays**: the single-frame renderer. It is the one preview that exercises dcmnorm's render options (frame index,
  window centre/width, modality/VOI LUT, ICC, scale, pad, PNG/JPEG, JPEG quality), which the Viewer's GPU path does not
  expose. It is a few hundred lines and has no state beyond one `<img>`. The tab is renamed "Preview Frame".
- **Changes**: a multi-frame, slide, volume or multi-file load no longer switches mode. The file banner badge reads
  "Viewer: Cine (n fps)", "Viewer: WSI slide", "Viewer: 3D volume", from `meta.recommendedRenderer`, and the preview
  tab shows the "Open in dcmnorm Viewer" call to action (wired in Task 4; here only the markup, `id="open-in-viewer"`
  buttons disabled until Task 4). Multiple dropped files: every valid file is kept in `state.files` (`File[]`), the first
  valid one is the working file for the tool tabs, and the banner says "N DICOM files (tools use <name>)".
- Samples row relabelled: "CT", "MR", "Multi-frame US (48f)", "WSI slide (JPEG 2000 tiles)", "Enhanced CT
  (64 frames)", "Structured Report" (same `data-sample` names).

**Interfaces:**
- Produces in `app.js` state: `state.files: File[]` (the valid files of the current load; a sample becomes
  `new File([bytes], name, {type: "application/dicom"})`), still `state.fileName`, `state.bytes`, `state.instance`,
  `state.meta`. `setFileLoaded(name, bytes)` and `setMultiFilesLoaded(files)` keep their signatures. Task 4 reads
  `state.files`.
- Produces DOM ids kept stable for tests: `#dropzone`, `#file-input`, `.sample-btn[data-sample]`, `#file-name`,
  `#file-valid-badge`, `#file-renderer-badge`, `#btn-render`, `#render-preview`, `#render-stats`, `.tab[data-tab]`
  (`render`, `json`, `edit`, `transcode`, `codecs`, `usage`), `#json-output`, `#btn-edit-apply`, `#btn-transcode`,
  `#transcode-result`, `#wasm-status`, `#open-in-viewer` (preview tab), `#open-in-viewer-banner`.

- [ ] **Step 1: Write the failing test** `bindings/wasm/test/playground-static.mjs` (plain `node:assert`): read
  `playground/index.html` and `app.js` and assert no `id="renderer-cine"|"renderer-wsi"|"renderer-mpr"|"mode-btn-`,
  no `buildVolumeFromFiles`, `reformatPlaneRgba`, `renderFrameRgba` in `app.js`; every `$("...")`/`getElementById`
  id used by `app.js` exists in `index.html` (guards against a trim leaving a dangling lookup, which would throw at
  load); every `data-sample` file exists in `playground/samples/` or `test/files/`; `app.js` is under 900 lines.
- [ ] **Step 2: Run.** `cd bindings/wasm && node test/playground-static.mjs`. Expected: FAIL.
- [ ] **Step 3: Trim `index.html`** per the lists above: drop the mode bar and the three renderer panels, keep
  `renderer-single`'s content as the Preview tab body (heading "Preview a frame"), drop usage-tab text about cine, WSI
  and MPR (usage section 1 becomes "Browser: tags, render a frame, edit"; keep the `renderFrame` snippet, drop the
  RGBA/volume snippet and mention the Viewer), the dropzone hint (remove the cine/WSI/MPR auto-detect sentence),
  and add the call-to-action block and banner button.
- [ ] **Step 4: Trim `app.js`** per the lists; keep `runRender` and the unchanged tool functions
  (`runJsonInspect`, `runEditTags`, `runTranscode`, tabs, codec table, downloads). A file with no pixel data keeps the
  existing "no image pixel data (e.g. Structured Report / PDF)" placeholder. Invalid files in a multi-drop are reported
  in `#global-error` ("2 of 5 files are not DICOM and were skipped"), valid ones loaded (Review Focus 4).
  Keep `loadWasmModule`/`fetchSample` candidate lists (`./pkg/`, `../pkg/`; `./samples/`, `../../../test/files/`):
  local development depends on them (Review Focus 5).
- [ ] **Step 5: Trim `style.css`** to the selectors still in use (grep every class of `index.html`/`app.js` against the
  stylesheet; delete rules for removed classes; keep generic ones such as `.btn-row`, `.toolbar` if used). Bump the
  `?v=` query on the two asset links.
- [ ] **Step 6: Run.** `node test/playground-static.mjs`, `npm test`; then by hand: `npm run playground`, open
  `http://localhost:8080/bindings/wasm/playground/`, load `ct.dcm`, confirm render, JSON, edit, transcode, no console
  errors. Expected: static test PASS.
- [ ] **Step 7: Commit.** `git add bindings/wasm && git commit -m "feat(playground): drop cine, WSI and MPR viewing; keep the toolkit and a single-frame preview"`.

---

### Task 4: "Open in dcmnorm Viewer" and the cross-links in the Playground

**Files:**
- Modify: `bindings/wasm/playground/app.js`, `bindings/wasm/playground/index.html`, `bindings/wasm/playground/style.css`
- Test: `bindings/wasm/test/playground-static.mjs` (extend); the browser behaviour is pinned in Task 6

**Interfaces:**
- Consumes: the handoff protocol (this plan); `state.files` (Task 3).
- Produces in `app.js`:
  - `resolveViewerUrl(): Promise<string>`: first of `"./viewer/"` and `"../../../viewer/app/index.html"` whose `HEAD`
    answers 2xx; falls back to `"./viewer/"`. Run once at startup; the result is stored in `state.viewerUrl` and
    written to every `a[data-viewer-link]`. (Resolved before any click, so `window.open` keeps the user gesture.)
  - `openInViewer(files: File[]): boolean`: `window.open(state.viewerUrl + "#handoff=opener", "_blank")` (no
    `noopener`); on `null` shows "The browser blocked the new window. Allow pop-ups, or open the Viewer and drop the
    files there." in `#global-error` and returns false. Otherwise listens for `message` events with `event.source ===
    w && event.origin === location.origin && event.data?.type === "dcmnorm:handoff-ready"`, replies once with
    `w.postMessage({type: "dcmnorm:handoff-files", files}, location.origin)`, removes the listener, and gives up
    silently after 30 s.

- [ ] **Step 1: Extend the static test:** `app.js` contains the two protocol strings exactly as in the protocol section;
  `index.html` has `a[data-viewer-link]` in the header nav and footer, `#open-in-viewer` and
  `#open-in-viewer-banner`; no `noopener` token in the `window.open("...handoff` call.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Header nav pill "Viewer" (`data-viewer-link`, same-tab, title "dcmnorm Viewer: full study
  viewer"); footer link; the banner button and the preview-tab call to action ("Open N file(s) in dcmnorm Viewer",
  enabled whenever `state.files.length > 0`); the call to action is emphasised (`btn-primary`) when
  `meta.recommendedRenderer` is `cine`, `wsi` or `mpr` or more than one file is loaded. Edit and Transcode result
  panels get "Open result in Viewer" (wraps `lastEditedBytes` / `lastTranscodedBytes` in a `File` named like the
  download). The `.mode`/`pill-link` CSS is reused; add only what is missing.
- [ ] **Step 4: Run.** `cd bindings/wasm && node test/playground-static.mjs && npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add bindings/wasm && git commit -m "feat(playground): open the loaded files in the Viewer; cross-links"`.

---

### Task 5: One staging script for the Pages layout, used by the release workflow

**Files:**
- Create: `viewer/scripts/stage-pages.mjs`
- Modify: `.github/workflows/release.yml` (the two staging steps of `build-wasm`), `viewer/package.json`
  (`"stage-pages": "node scripts/stage-pages.mjs"`)
- Test: `viewer/test/stage-pages.test.js`

**Interfaces:**
- Consumes: `buildSite({out}) -> {hash}` exported by `viewer/scripts/build-site.mjs`.
- Produces: `stagePages({ out, sha? }): { viewerHash: string }` (exported) and the CLI
  `node viewer/scripts/stage-pages.mjs --out <dir> [--sha <8 hex>]`. Resulting layout of `<out>`: the Playground
  files at the root, `pkg/` (from `bindings/wasm/pkg`), `samples/` (the `ct.dcm mr.dcm us.dcm wsi_ybr.dcm sr.dcm`
  that exist in `test/files/`, on top of the playground's own `samples/`), `viewer/` (the built Viewer site),
  `.nojekyll`. With `sha`, `index.html`'s `style.css` and `app.js` references get `?v=<sha>` (replacing any existing
  `?v=`). Throws if `bindings/wasm/pkg/dcmnorm_wasm.js` is missing. Replaces the existing shell, byte for byte in
  behaviour (the `cp` list and the sed stamping are the contract).

- [ ] **Step 1: Write the failing test** `viewer/test/stage-pages.test.js`: stage into a temp dir with
  `sha: "abcd1234"`; assert `index.html`, `app.js`, `style.css`, `og-image.png`, `pkg/dcmnorm_wasm.js`,
  `pkg/dcmnorm_wasm_bg.wasm`, `samples/cine_demo.dcm`, `samples/ct.dcm`, `viewer/index.html`, `.nojekyll` exist;
  `index.html` contains `style.css?v=abcd1234` and `app.js?v=abcd1234` and no second `?v=`; without `sha` the existing
  query stays; staging twice into one dir is idempotent (Review Focus 6). Missing pkg: assert it throws (point at a
  temp repo root through an optional `repoRoot` argument).
- [ ] **Step 2: Run.** `cd viewer && node --test test/stage-pages.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `stagePages`** with `node:fs` copies and a regex replace for the stamp.
- [ ] **Step 4: Workflow.** In `release.yml` replace the two steps "Stage static Playground site for GitHub Pages" and
  "Build the viewer into the GitHub Pages site (/viewer/)" by one step: `cd viewer && npm ci && npm run sync-wasm &&
  node scripts/stage-pages.mjs --out ../_site --sha "${GITHUB_SHA::8}"`, keeping `set -euo pipefail` and the upload
  step unchanged.
- [ ] **Step 5: Run.** `cd viewer && npm test`. Then locally `node scripts/stage-pages.mjs --out /tmp/claude-1000/s/730229006454/scratchpad/pages-check`
  and serve it: `/` is the Playground, `/viewer/` the Viewer. Expected: PASS and both pages load.
- [ ] **Step 6: Commit.** `git add viewer .github && git commit -m "build: stage the Pages site (Playground at /, Viewer at /viewer/) with one script"`.

---

### Task 6: Playwright smoke for the Playground and the cross-links

**Files:**
- Create: `viewer/playwright.playground.config.js`, `viewer/test/playground/server.js`,
  `viewer/test/playground/playground.spec.js`
- Modify: `viewer/package.json` (`"test:playground": "playwright test -c playwright.playground.config.js"`),
  `.github/workflows/lint.yml` (`viewer` job: after "UI tests against the built site" add a step "Playground UI tests":
  `npm run test:playground`, working-directory `viewer`; and, if the workflow has `paths:` filters, add
  `bindings/wasm/playground/**` to those that gate the `viewer` job)

**Interfaces:**
- Consumes: `stagePages` (Task 5), `viewer/test/ui/fixtures.js` (`test`, `expect`; reads `DV_UITEST_WEB`).
- Produces: a config like `viewer/playwright.config.js` but `testDir: "./test/playground"`,
  `globalSetup: test/playground/server.js`, `outputDir: ./test/playground/artifacts/test-results` (gitignored like the
  ui one). `server.js` stages into `os.tmpdir()/dv-pages-*` with `stagePages({out})`, serves it with the same static
  handler as `viewer/test/ui/server.js` (extract that file's `handler`/`TYPES` into `viewer/test/ui/static-handler.js`
  and require it from both, rather than copying), sets `DV_UITEST_WEB`, and removes the directory in teardown.

- [ ] **Step 1: Write the spec** (each test opens `${WEB}/`; all run under the shared console-error and off-origin
  fixture):
  - `playground loads and offers only toolkit tabs`: `#wasm-status` eventually contains "Ready"; tab labels are exactly
    Preview Frame, Inspect JSON & Tags, Edit / Anonymize, Transcode, Transfer Syntaxes, How to Use; `.mode-btn` count 0;
    `<title>` contains "Playground" and not "Demo".
  - `sample CT: validate, preview, inspect, edit, transcode`: click `[data-sample="ct.dcm"]`; `#file-valid-badge` is
    "Valid DICOM"; `#btn-render` -> `#render-preview` has a `src` starting `blob:` and `naturalWidth > 0`;
    JSON tab output non-empty and contains `SOPInstanceUID` or `00080018`; Edit tab: set PatientName to `PLAY`, apply,
    result visible; Transcode tab: choose Explicit VR Little Endian (`1.2.840.10008.1.2.1`), run, `#transcode-result`
    visible.
  - `multi-frame sample points to the Viewer`: `[data-sample="cine_demo.dcm"]`; `#file-renderer-badge` text starts
    with "Viewer:"; frame index 3 renders; `#open-in-viewer` enabled.
  - `SR sample has no preview`: `sr.dcm` loads; the preview placeholder says "no image pixel data".
  - `mixed drop`: `setInputFiles` on `#file-input` with `ct.dcm` and `notdicom.txt` (from `test/files`); the CT loads,
    `#global-error` mentions the skipped file, `#open-in-viewer` still enabled (Review Focus 4).
  - `open in Viewer hands the files over`: load `ct.dcm`; `context.waitForEvent("page")` while clicking
    `#open-in-viewer`; the popup's URL pathname ends `/viewer/`, its hash becomes empty, and within 15 s it shows an
    opened study (reuse the readiness selector `local-viewer.spec.js` waits on after opening files; read that spec,
    do not guess) and the open screen is gone; the popup made no off-origin request (fixture).
  - `Viewer link back`: on `/viewer/` the Playground link (`[data-dv-brand=playground]`) is visible and clicking it
    reaches `/` with the Playground loaded. (Its default href is the absolute Pages URL, so the test routes
    `https://pohcee.github.io/dcmnorm/` to the staged `/` with `page.route` instead of letting it leave the origin.)
  - `Playground header link to the Viewer` goes to `/viewer/` and the open screen shows.
  - `handoff hash without an opener falls back at once`: goto `/viewer/#handoff=opener`; the open screen is visible
    within 2 s and `location.hash` is empty (Review Focus 3).
  - `handoff from a foreign opener is ignored`: from a page on `/` call `window.open("/viewer/#handoff=opener")`,
    then `postMessage` a files message whose `source` check cannot pass (post it from a different window than the
    opener, e.g. a second page of the same context via `page2.evaluate` targeting the popup is not possible without a
    reference; instead assert via the Node test in Task 2 and here only that a popup never answered stays on the open
    screen after the READY message is not replied to, using `page.waitForTimeout(500)` and an `expect` that the open
    screen is still visible). Keep this test small; the unit test carries Review Focus 1.
- [ ] **Step 2: Run.** `cd viewer && npm run test:playground`. Expected: FAIL until config and server exist, then PASS
  once Tasks 1-5 are in.
- [ ] **Step 3: Implement the config, server and static-handler extraction.** Run `npm run test:ui` to see the Viewer
  suite is unaffected by the extraction.
- [ ] **Step 4: Run all.** `cd viewer && npm test && npm run test:ui && npm run test:playground`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add viewer .github && git commit -m "test(playground): Playwright smoke for the Playground and the Viewer cross-links"`.

---

### Task 7: Documentation

**Files:**
- Modify: `docs/viewer.md`, `README.md`, `bindings/wasm/README.md`, `viewer/README.md`, `viewer/PORTED_FROM.md`
  (only if it mentions the demo)
- Test: `viewer/test/docs.test.js` (new)

**Interfaces:** consumes the protocol section and the names fixed in Tasks 1-6.

- [ ] **Step 1: Write the failing test** `viewer/test/docs.test.js`: every relative markdown link in `README.md`,
  `docs/viewer.md`, `bindings/wasm/README.md`, `viewer/README.md` resolves to an existing path (strip `#anchor`);
  `docs/viewer.md` contains the headings "The Playground", "Opening files from the Playground" and the strings
  `dcmnorm:handoff-ready`, `dcmnorm:handoff-files`, `playgroundUrl`; the three READMEs each link to
  `https://pohcee.github.io/dcmnorm/viewer/`; none contains "Live demo" or "wasm demo" (case-insensitive).
- [ ] **Step 2: Run.** `cd viewer && node --test test/docs.test.js`. Expected: FAIL.
- [ ] **Step 3: `docs/viewer.md`.** Extend, do not rewrite:
  - Intro: one sentence "For the toolkit (inspect tags, edit, anonymize, transcode) see the Playground."
  - New section "The Playground": what it is (the site root, `bindings/wasm/playground`), what it keeps and drops and
    why (the decision in Task 3), the two live URLs, how to run it locally (`npm run playground`).
  - New section "Opening files from the Playground": the handoff protocol (URL hash, two message types, origin and
    source checks, the 10 s fallback, nothing stored, files cross by reference), and how another same-origin page may
    use it.
  - In "Embedding": `branding.playgroundUrl` (default, custom, `null` hides the link).
  - Remove "No WSI view yet" only if phase 4 has landed; otherwise leave (not this phase's claim).
- [ ] **Step 4: READMEs.** Root `README.md`: badges "Playground" and "Viewer" (links to the two URLs); a short "Browser
  tools" section: the Viewer (what it opens, offline PWA, not for diagnostic use, link to `docs/viewer.md`) and the
  Playground, and how they connect. `bindings/wasm/README.md`: replace the "Live interactive demo" bullet by Playground
  and Viewer bullets, add a "Related: dcmnorm Viewer" paragraph (a full viewer built on this package, `viewer/`), keep
  the install docs. `viewer/README.md`: replace "Work in progress: ... package scaffold" with what exists (open files,
  folder or zip; PWA; the host API pointer), add a "Playground" paragraph and the handoff pointer.
- [ ] **Step 5: Run.** `cd viewer && npm test`. Expected: PASS.
- [ ] **Step 6: Commit.** `git add README.md docs bindings/wasm/README.md viewer && git commit -m "docs: the Playground, the Viewer handoff and README sections"`.

---

## Self-review (spec coverage)

- Spec 9 Playground bullets: keeps toolkit tabs and single-frame preview (Task 3), drops cine/MPR/WSI with "Open in
  dcmnorm Viewer" passing the same files (Tasks 3, 4, 2), the two link to each other (Tasks 2, 4, 6), `release.yml`
  stages the Viewer beside the Playground (Task 5; the layout was already staged by phase 1-2, now by one script).
- Spec 2 goal "Two demos": naming everywhere (Task 1), docs (Task 7).
- Phase 6 line: rename and trim (1, 3), cross-links (2, 4), docs (7). Tests (5, 6) are the added gate.

## Decisions made by the planner

- Directory renamed to `bindings/wasm/playground`; no `demo` alias for the npm script or the path (old local URLs break;
  the Pages URL does not).
- The single-frame preview stays because it exposes render options the Viewer does not; everything GPU/stack/volume
  based goes.
- Handoff by opener `postMessage`, not IndexedDB or URL: nothing stored, no size limit, `File`s pass by reference,
  matches "nothing is stored" in `docs/viewer.md`. Cost: it needs a popup/tab opened by the Playground (not a
  `noopener` link). A non-opener visit falls back to the open screen.
- Folder drops into the Playground are not added (file list only, as today); the Viewer handles folders.
- The Playground link in the Viewer is a branding slot with an absolute default URL, so hosts (SafeBridge) can hide it
  with `playgroundUrl: null`; the page itself stays CSP-clean.
- `og-image.png` is kept; it still shows what dcmnorm can render. Regenerating a Playground-specific card is a
  follow-up.
- The Playground suite lives in `viewer/` (reuses its Playwright install, fixtures and static handler) with its own
  config and npm script, rather than adding a second Playwright install under `bindings/wasm`.
- `release.yml` staging moves into `viewer/scripts/stage-pages.mjs` so CI tests the deployed layout; the sha stamping
  behaviour is preserved.
- Whether `docs/viewer.md` "No WSI view yet" is removed depends on phase 4 and is left to whoever lands last.
