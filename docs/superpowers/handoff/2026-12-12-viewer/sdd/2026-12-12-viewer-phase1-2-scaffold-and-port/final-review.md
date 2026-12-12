# Final review: dcmnorm Viewer phases 1-2 (98bcee6..195e2ed, branch viewer/design)

Reviewer passes:
1. Plan, spec §5/§10-13 and ledger read in full.
2. The focused package: CI diff, start.js, providers, open-shell, private-tags, storage-migrate, hooks, scripts, sw.js, tests, package.json/PORTED_FROM.
3. Targeted `git diff 4670f17:<old> HEAD:<new>` on decode-pool, decode-worker, wasm-source, file-index, study-source, viewer-main, study-store, measurement-save, registration-controller, key-images, plus spot reads.
4. Cross-task checks: the host path end to end for each provider kind, references to deleted modules, rename leftovers, and the SafeBridge-adoption story. I compared against SafeBridge at b7e3ed3dd339 read-only (`git grep`).
5. Security: DOM sinks and escaping, CSP, archive handling, service worker scope and caching.
6. CI workflows.
7. `cd viewer && npm test`: 70/70 pass. The working tree was untouched.

## Strengths

- **Read seam.** The seam is clean and small:
  - `StudyFileProvider` matches spec §5.1, and `providerFor` wraps the three built-in kinds.
  - `toSyncSource`, `openReadable` and `closeReadable` cover `file`, `bytes` and `opfs`.
  - file-index and the decode worker were converted completely from `blob` to `readable`. No leftover `.blob` access remains on the viewer path; the only `.blob` uses left are inside the import engine, which is correct.
  - The OPFS handle is opened per job and closed in `finally`.
- **Host path end to end** (`start({provider})` → open-shell → `DVStudySource.wasm({provider})` → `indexFiles(provider)` → `provider.readable(id)` → worker): it holds for every provider kind.
  - Files, directory and zip yield structured-cloneable `{kind:"file"}` Blobs.
  - A host's `bytes` or `opfs` readable is routed correctly, including a `readable()` that returns a Promise.
  - `list()` or `readable()` failures surface as coded `DV_PROVIDER_FAILED` / `DV_NO_STUDIES` rejections (fixed in 872e0b9).
- **Private-tag compat.** The creator lookup is correct, and I checked it against SafeBridge's writer: `dicom-common.js` and `gsps.js` always write `(0099,0020) SAFEBRIDGE`, so the new reader finds every SafeBridge-made GSPS. The compat tests use `writeJson`/`readJson`, which is real coverage.
- **XSS posture is good.**
  - The page's CSP has `script-src 'self' 'wasm-unsafe-eval'`, `object-src 'none'`, `base-uri 'self'` and `form-action 'none'`, with no `unsafe-inline` script.
  - Every HTML-string sink I checked escapes its DICOM-derived values: viewer-main patient meta, series panel, SR/KOS renderers, findings panel, key-images strip, cache progress.
  - The new code (open-shell chooser, summary) uses `textContent` and `title` only.
  - Archive entry paths are only identifiers and text, never written anywhere, so there is no zip-slip surface in phases 1-2.
- **Service worker.**
  - Its scope is the page folder.
  - It caches only the build's own precached GETs on the same origin.
  - Study data (File/Blob, `blob:` URLs) is never intercepted or stored.
  - There is no `skipWaiting`, so builds are never mixed.
- **Deleted modules.** None is still loaded. The leftover references are `typeof`-guarded (`ReadingBar`, `ViewerReporting`, `DVReadingStation`), so they cause no console errors.
- **CI.**
  - Action refs (`checkout@v7`, `setup-node@v7`, `rust-cache@v2`, `rust-toolchain@stable`) match the repo's other jobs.
  - The wasm-bindgen install mirrors release.yml.
  - `permissions: contents: read` is inherited.
  - The built-site UI run (195e2ed) is a good guard for closure misses.
  - release.yml's `build-wasm` job already has Node 22 for the new staging step.
- **Tests.** They exercise real behaviour: the seam over a real WasmSource, compat via real wasm round-trips, a deterministic site build, and a migration that never overwrites.

## Issues

### Critical (Must Fix)

None.

### Important (Should Fix)

**1. The service worker can keep serving a stale page and manifest forever.**
- Where: `viewer/scripts/build-site.mjs:25-32`.
- What: the build hash covers only the closure (`collectAppFiles`). That closure does not include `app/index.html`, `app/manifest.webmanifest` or the `app/sw.js` template. I verified this: `collectAppFiles()` has 132 files, and none of the three is among them.
- Why it matters:
  1. Change only the page markup (or the manifest, or sw.js logic), and `BUILD` and `PRECACHE` stay the same, so the generated `sw.js` is byte-identical.
  2. The browser then never installs a new worker.
  3. The old worker serves navigations to `index.html` cache-first (`app/sw.js:49`).
  4. So every returning visitor of the Pages site, not only installed-PWA users, keeps the old page until some JS or CSS file also changes.
  5. Worse, a markup change that pairs with a JS change shipped later can then mix old markup with new code. That is exactly what the "never mixes two builds" design is meant to prevent.
- Ledger: this is Task 7's deferred "hash excludes sw.js template / HTML rewrite". It should not have been deferred.
- Fix: feed `PAGE`, `MANIFEST` and `app/sw.js` (path + bytes) into the hash, or hash the final written outputs. Add a site-build test that changes only `index.html` (in a temp copy) and asserts the hash changes.

**2. NOTICE does not list the third-party licences, which a Global Constraint requires.**
- Where: `viewer/NOTICE`.
- What: the plan says third-party licences "(Bootstrap, jQuery, Font Awesome, pdf.js) ... are listed in `viewer/NOTICE`". NOTICE lists only dcmnorm-wasm. The LICENSE files do sit beside each vendored package (`app/vendor/*/LICENSE*`), so the files are present but not declared.
- Also: "See ../LICENSE" points outside the package, so an npm tarball from `files:` would ship no licence text.
- Fix:
  - List bootstrap-3.3.6 (MIT), jquery-2.1.3 (MIT), fontawesome-free-5.0.6 (CC BY 4.0 icons / SIL OFL 1.1 fonts / MIT code) and pdfjs-5.7.284 (Apache-2.0), with their paths.
  - Add `viewer/LICENSE` (or copy it in) and add it to `files`.

**3. A host cannot give `DcmnormViewer.start` its own `StudySource`, so the registered "remote" kind is unreachable through the public API.**
- Where: `viewer/src/start.js:73-125` and `viewer/src/viewer/open-shell.js:473`.
- What:
  - The shell always builds `DVStudySource.wasm({provider})`. Nothing ever calls `DVStudySource.create(kind)` with a host kind.
  - The only documented way to plug a remote source in is the bare global `startViewer(source, studyUid)` (`viewer-main.js:7`). That path bypasses the session, so `DcmnormViewer.plugins()`, `can()`, `sink()` and `branding` are all empty, and the host's `protocolStore` plugin is silently ignored.
  - It also contradicts §13: "nothing outside DV* and DcmnormViewer is public".
  - Spec §13 says SafeBridge "can then plug its RemoteStudySource back in from its own repo". The seam (`register`, capability-gated paths) exists, but there is no entry point that uses it.
- Ledger: Task 3's minor "host boot awkward ... Task 6 DcmnormViewer.start should address" was only half-addressed (the provider half).
- Fix: accept `start({ source, studyUid })` (a StudySource instance, or `{ kind, options }` through `DVStudySource.create`). It should skip the shell and call `startViewer` inside the session, so plugins, sink and branding still apply. Add one seam test that starts with the fake remote source and asserts that `DcmnormViewer.can("protocolStore")` is honoured.

**4. The unsupported-browser screen ignores missing module workers (plan Review Focus 3 deviation).**
- Where: `viewer/src/start.js:37-43`.
- What: Review Focus 3 says "No WebGL2 **or no module workers**". `missingFeatures` checks only that `Worker` exists. Browsers with `Worker` but without module workers (Firefox < 114, Safari < 15) start a classic worker that fails at its first `import`. The user then gets a read failure ("The files could not be read: ...") instead of the unsupported message. The UI test only deletes `WebGL2RenderingContext`.
- Real-world incidence is low today, but the plan made this binding, and the fix is small.
- Fix: use the standard feature probe, `new Worker("data:,", { get type() { supported = true; return "module"; } })`, then terminate it. A `blob:` URL also works; the CSP allows `worker-src blob:`. Add a spec case that overrides `Worker` to ignore `type`.

### Minor (Nice to Have)

**5. "Save registration to study" is offered but always fails.**
- Where: `src/viewer/registration-controller.js:437`. The memory store's `store()` returns 404 → "The registration could not be saved to the study."
- This is the same as SafeBridge local mode, but on the public demo it is a dead action.
- Fix: add `|| !studySourceCan("registrationStore")` (or the source's `register` capability) to `disabled`.
- Ledger: Task 3 deferred this to phase 5. I recommend the one-line fix now.

**6. The Help link 404s until docs/viewer.md exists.**
- Where: `app/index.html:37`, `src/viewer/branding.js:14`.
- The next release tag would publish the broken link.
- Fix: point it at `viewer/README.md` until phase 6 (ledger Task 4).

**7. Custom DOM events escaped the rename.**
- Where: `sb:findings-changed` (`key-images.js:403`, `findings-panel.js:361`) and `sb:study-unreadable` (`study-store.js:1822`, `viewer-main.js:42`).
- They are consistent with each other, so nothing is broken. But they are host-visible names, and the `rename.test.js` regex misses `sb:`.
- Fix: rename them to `dv:` and add `sb:` to `OLD_IDENT`.

**8. Stale references to SafeBridge docs and environment in comments.**
- `docs/local-viewer.md` is cited in about 10 places (it does not exist here).
- `SBR-1` appears in `measurements.js`.
- The `DV_VOLUME_MAX_MB` / `DV_STACK_SLAB_MB` comments in `wasm-source.js` came from a mechanical rename of render-server environment names that do not exist under DV.
- `test/ui/local-viewer.spec.js:9` cites `src/web/sb-website/...`.
- `hanging-protocol.js:15` cites `src/api/sb-api/...` and a test that is not here.

**9. Dead code carried over.**
- The patient-disc flow in open-shell (`DV_DISC_CONTENT`, `DV_DISC_WORKER`, `DISC_LABEL`, about 200 lines). There is no dcmnorm disc builder, per the Task 5 ruling.
- The `SurfaceManager` / `DVReadingStation` station path, which became unreachable after reading-station.js was deleted.
- `typeof ReadingBar` / `ViewerReporting` hotkey hooks in `viewport-grid.js:526-530` and `findings-panel.js:109`. These are non-DV global plugin points that bypass `plugins.reporting`.
- Fix: remove these, or note them in PORTED_FROM as adoption hooks.

**10. DVHooks are unguarded and run on every update event.**
- Where: `measurement-save.js:351`, `key-images.js:218`.
- A host hook that throws propagates into the MeasurementStore listener.
- `workspaceRecords()` is rebuilt on every `update` event, including every pointer move of a drag, even while the hook is a no-op.
- Fix: wrap the call in try/catch, and coalesce it (rAF or microtask). Ledger: Task 3.

**11. storage-migrate is too broad and too eager.**
- Where: `src/viewer/storage-migrate.js`.
- It copies every `sb-*` key, not just the viewer's (`hanging-protocols`, `gpu-shared`, `gpu-max-stack-mb`, `viewer-sidebar-tab`). On SafeBridge's origin that duplicates unrelated portal state.
- `dv-migrated-v1` is written but never read, so a `dv-*` key the viewer removes later would be resurrected on the next load. No viewer code removes one today.
- Fix: use an allow-list of keys, and return early when `dv-migrated-v1` is set. Ledger: Task 5.

**12. In-memory archive spooling has no total cap.**
- Where: `src/core/providers/collected.js` `memorySpool`.
- `Uint8Array.from(bytes)` copies every chunk, and a large deflated zip or tgz is held whole, so a multi-GB deflated archive can crash the tab. Stored-method zips are sliced and are fine.
- Spec §4 already plans OPFS for archive contents later.
- Fix: add a byte cap with a clear message now, or defer to the OPFS provider work.

**13. A host's `bytes` WorkerReadable is structured-cloned into every decode job.**
- Every `frameTexture`/`render` message carries the whole buffer (`wasm-source.js` `_file`).
- This is fine for "small" files as §5.1 says. Fix: document it in `worker-readable.js`.

**14. With a host provider, the top bar "Open..." reloads the host's page.**
- Where: `start.js:114`. `onOpenAgain` is not overridable through `start()`.
- Ledger: Task 6, "pick buttons inert".
- Fix: add `start({ onOpenAgain })`, or hide the button when a provider was given.

**15. The `protocolStore` plugin interface is undocumented.**
- Where: `start.js` header comment, and `hanging-protocol-client.js` `createStore`.
- Fix: document the methods a host must implement.

**16. The lint.yml viewer job runs on every PR with no path filter.**
- It does a full wasm release build plus two Playwright runs, which is about 10-30 min each time.
- Fix: consider `paths:` (`viewer/**`, `bindings/wasm/**`, `crates/**`, `Cargo.*`) or a separate workflow.

**17. Spec problem for phase 5, not this branch.**
- Spec §13 says DV-written GSPS "keep ... the same private element slots ..., so today's SafeBridge reads them".
- Today's SafeBridge reader (`measurement-save.js` at b7e3ed3) accepts only `ContentLabel === "SB_MEASURE"`. A `DV_MEASURE` object is invisible to it whatever the slots.
- Phase 5's plan must either write `SB_MEASURE` (marked compat) or require SafeBridge to update its reader first.

## Ledger triage

**Fix before merge**
- Task 7 minor "hash excludes sw.js template / HTML rewrite": promoted to Important #1.
- Task 3 minor "Save registration to study always fails until sink": one-line disable (Minor #5).
- Task 4 minor "help link to docs/viewer.md 404": retarget to `viewer/README.md` before any release tag publishes Pages (Minor #6).
- Task 3 ruling "multi-window deleted ... record in final summary": not yet recorded. `PORTED_FROM.md` and `README.md` have no "multi-window" note. Add one line.

**Resolved on the branch (verified)**
- Task 1 "bench timeout setTimeout never cleared": fixed in 195e2ed.
- Task 1 ruling "npm test glob": `node --test test/*.test.js`, 70 tests, no specs picked up.
- Task 2 "spec SafeBridge strings / SB_UITEST env": `branding.test.js` now walks `test/` too.
- Task 3 Important "warm has no consumer": header corrected.
- Task 4 Important "ticket numbers": the test enforces it.
- Task 4 "garbled comments": the cited spots read correctly now.
- Task 5 "PORTED_FROM.md SBStudySource": none left.
- Task 6 "precache must include ../src": `site-build.test` asserts it.
- Task 6 Important "session.opened never settles": fixed in 872e0b9.
- Task 6 "start.js header garbled": reads correctly.
- Task 7 rulings (built-site UI run, bench timer): in.

**Fine to wait, with a named later home**
- Phase 3 (decode / OPFS work):
  - Task 6: OPFS readable not browser-tested.
  - Task 6: read-only sync handle needs Chromium 121+.
  - Task 6: archive entries are `{kind:file}` Blobs, not bytes (update the spec text).
- Phase 5 (write path / plugins):
  - Task 3: DVHooks not try/catch-wrapped. Do it when the hook gets a real consumer (Minor #10).
  - Task 6: plugins gating nominal.
  - Task 3: dead CSS / ToolbarMirror reading-bar id.
- SafeBridge adoption plan:
  - Task 3: mprVolumeTexture gate only on the 2D-MPR branch. Only a host remote source without `mprVolumeTexture` hits it.
  - Task 6: `close()` is not a full teardown (reload).
  - Task 6: autostart off leaves the pick buttons inert.
  - Task 5: old `sb-local-viewer-*` SW caches not cleaned. Different origin from Pages, so this only matters on SafeBridge's origin.
  - Task 5 ruling: SB_DISC without compat.
  - Task 5: storage-migrate rescans each load. Pair it with Minor #11's allow-list.
- Any time / housekeeping:
  - Task 1: `bench/lib.mjs` `startsWith(base)` without separator (localhost throwaway bench).
  - Task 1: smoke doesn't assert the expected stage keys. Worth doing soon, because otherwise a missing stage passes vacuously.
  - Task 1: `make_tomo.py` FileNotFoundError; `run.mjs:496` readability.
  - Task 2: fixtures don't observe WebSocket traffic. The CSP `connect-src 'self'` already blocks cross-origin sockets.
  - Task 2: closure floor `>100`.
  - Task 3: `wasm()` routes via the registry; test leaks the "remote" registration.
  - Task 3: `study-source.js` long wrapped line.
  - Task 4: ticket regex misses repeated-digit tickets.
  - Task 5: "SBR-1" / sb-api path comments (Minor #8).
  - Task 5: `privateText` duplicates `textOf`.
  - Task 6: `list()` not abortable mid-walk.
  - Task 6: cleanDicom error class changed; double progress events.
  - Task 6: `startViewer` throwing after `opened` resolves rejects with an uncoded error.
  - Task 7: determinism test doesn't vary order.
  - Task 7: unrelated start.js reflow.

**Rulings that hold**
- Branch in the main checkout.
- T4 branding location, moved in T6.
- T6 debug counter `__dvDecodePool`, a tiny prod hook.
- MPR gated on `mprVolumeTexture`.
- Multi-window deleted (once recorded).
- SB_DISC without compat.
- Bench timer promoted.
- Built-site UI run promoted.

**Note:** ledger line 87 says Task 7 is "review clean pending scoped re-review". This review covers 195e2ed, and I found nothing wrong in that commit itself.

## Declined to judge

- **Un-namespaced classic globals vs §13.** `ViewportController`, `StudyStore`, `startViewer`, `escapeHtml`, `MprController`, etc. remain, against §13's "nothing outside DV* and DcmnormViewer is public". The plan scoped Task 5 to SB*→DV*, and §5 keeps classic scripts for v1. This is a plan/spec tension for a later phase.
- **npm publish readiness.** §13 lockstep publish, the declared `dcmnorm-wasm` dependency, and shipping without a synced vendor dir are not in the phase 1-2 plan. Only the LICENSE gap is raised (#2), because it ties to a Global Constraint.
- **DirectorySink path safety.** Paths built from untrusted Series/SOP UIDs are phase 5. Flagged for that plan: sanitise UIDs before using them as path segments.
- **Font Awesome to inline SVG** (§12) is later.
- **Feature parity with SafeBridge local mode beyond the ported tests.** Per the brief, I did not run Playwright.
- **Bench harness code quality and the §3 performance gates** are throwaway or phase 3.
- **localStorage shared across all pohcee.github.io project pages** is inherent to GitHub Pages hosting.
- **A full XSS audit of the ~48k verbatim-ported lines.** I checked every innerHTML/.html() sink in `src/viewer` and the CSP; a line-by-line audit of the ported code is outside this branch's change.
- **Owner-ruled scope decisions.** Removing multi-window (reading-station) and SafeBridge disc support are owner/ledger rulings; I only checked that they leave no errors.
- **Host markup coupling.** A host must copy app/index.html's ~600 lines of markup and ids. That is v1 by spec ("a host's page with the same markup and scripts").

## Recommendations

1. Fix Important #1 (hash inputs) and #2 (NOTICE/LICENSE) before merge. Both are mechanical.
2. Fix #3 (`start({source})`) before merge, or before the adoption plan is written. It is the one place where the §13 "SafeBridge plugs its RemoteStudySource back in" story does not hold as built. Everything else in the adoption story (provider/OPFS readable, branding, `protocolStore`, `DVHooks`, private-tag read-compat) holds.
3. Fix #4 together with Minors #5 and #6: small and user-visible on the public demo.
4. Phase 5's plan should resolve item 17 (DV_MEASURE invisible to today's SafeBridge) and the DirectorySink path sanitising before any builder is written.
5. Record the multi-window deferral in PORTED_FROM.md.

## Assessment

**Ready to merge?** With fixes.

**Reasoning:** The port is coherent across tasks:
- the read seam goes end to end for every provider kind;
- the deleted modules are gone with only guarded references left;
- read-compat with SafeBridge objects is verified against SafeBridge's real writer;
- the security posture (CSP, escaping, a service worker that stores no study data) is sound;
- CI is consistent with the repo.

None of the four Important items is a data-loss or security defect. They should land before merge because:
- #1 would put stale pages on the public site;
- #2 is a licence-compliance Global Constraint;
- #3 is the remaining gap in the spec's SafeBridge-adoption contract;
- #4 is a binding plan Review Focus item.
