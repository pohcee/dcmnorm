# Task 1 report
Status: DONE_WITH_CONCERNS. Commit 65f7997 feat(viewer): scaffold dcmnorm-viewer package, wasm sync and benchmark harness.

TDD: RED - `node --test test/` before package.json: fail 1 (no package.json / vendored VERSION). GREEN - after build + `npm ci` + `npm run sync-wasm`: `node --test` pass 2, fail 0. `node bench/run.mjs --smoke` (wsi.dcm + ct.dcm) printed "smoke ok", exit 0.

Files: viewer/{package.json,package-lock.json,.gitignore,README.md,NOTICE}, scripts/sync-wasm.mjs, test/package.test.js, bench/{lib.mjs (new shared server/evict/caller), run.mjs, followup.mjs (was run2), worker.js, main.js, make_tomo.py, fetch-slides.sh (not run), README.md, results/2026-12-11-{full,followup}.json}.

Concerns:
1. `node --test test/` fails on Node 22 (treats dir as a module). package.json test script is `node --test` (auto-discovers test/); README updated.
2. bindings/wasm/build.sh does not emit package.json/LICENSE into pkg/. sync-wasm falls back to bindings/wasm/package.json for the version and the repo-root LICENSE.
3. run/followup import `chromium` from `@playwright/test`. Server maps /wasm/* to app/vendor/dcmnorm-wasm so worker.js paths are unchanged. Added bench/data/ to .gitignore (default BENCH_DATA).
4. Smoke also runs a small volume stage (64x64x16). Smoke writes only at the end plus $BENCH_OUT/smoke.json.
5. make_tomo.py transcode CLI form is `dcmnorm --transfer-syntax UID in out`; not run end to end (the installed /usr/bin dcmnorm lacks RLE encode). fetch-slides.sh and the full bench not run.

## Fix round 1
sync-wasm now initSyncs pkg/dcmnorm_wasm.js with the wasm bytes in Node, calls version(), fails if it differs from the workspace version (manifest fallback removed), and stamps that version in VERSION. It also writes {"type":"module"} package.json into the vendor dir so Node can load the glue. New test: vendored binary's version() equals VERSION. npm test is now `node --test test/*.test.js`.
Verified: `npm run sync-wasm` -> "sync-wasm: dcmnorm-wasm 0.26.0 -> app/vendor/dcmnorm-wasm/"; `npm test` -> pass 3, fail 0 (first run failed 1: vendored ESM loaded as CJS, fixed by the package.json above).
