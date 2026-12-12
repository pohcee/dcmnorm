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
