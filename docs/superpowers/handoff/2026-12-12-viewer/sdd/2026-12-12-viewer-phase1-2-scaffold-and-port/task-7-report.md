(Report reconstructed by controller from the implementer's hand-back message; implementer did not write this file.) See ledger. Build: build-site.mjs buildSite({out})->{hash,files}; dist index.html+manifest+sw.js+app-<hash>/{app,src}; meta dv-service-worker filled with sw.js; DV_UITEST_SITE/DV_UITEST_PAGE switch; lint.yml viewer job; release.yml staging into _site/viewer. Tests: npm test 70/70; test:ui 12/12 (source) and 12/12 (built site); YAML parsed. Gaps: no RED run for site-build tests; bench smoke not observed to finish locally (>120s); CI job has no timeout; wasm-opt not installed in CI job.

## Fix round 1

1. `viewer/bench/lib.mjs` `caller`: the timeout timer is now cleared in `.finally()`. `time node bench/run.mjs --smoke` -> "smoke ok", real 0m0.871s (was ~3 min). Added `timeout-minutes: 30` to the lint.yml viewer job.
2. lint.yml viewer job: new step after `test:ui` runs `node scripts/build-site.mjs --out dist/site` then `DV_UITEST_SITE=dist/site npm run test:ui`. Locally: "build-site: 132 files, build 0aa30aa94c6d" and "12 passed (9.6s)". lint.yml parses with PyYAML.
3. `app/sw.js` header now says dist/site/sw.js.

`npm test`: 70 pass, 0 fail.
