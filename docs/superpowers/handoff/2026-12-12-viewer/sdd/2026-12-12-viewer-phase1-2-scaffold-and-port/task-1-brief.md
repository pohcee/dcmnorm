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

