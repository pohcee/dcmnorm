# SDD ledger — plan: docs/superpowers/plans/2026-12-12-viewer-phase1-2-scaffold-and-port.md
Spec: docs/superpowers/specs/2026-12-11-browser-viewer-design.md
Ruling: work on branch viewer/design in the main checkout (not main), no separate worktree — branch is already isolated from main; cost if wrong: none (nothing pushed).

## Pre-flight scan
| Rows | Produces / consumes | Finding |
|---|---|---|
| T1→T2 | T1 sync-wasm → app/vendor/dcmnorm-wasm; T2 repoints DCMNORM_WASM_MODULE + dicom.js there | consistent |
| T2→T6 | closure.mjs root/page; test server root | T6 text updates both; consistent |
| T3→T5 | SBHooks global renamed DVHooks in T5 | consistent |
| T4→T5 | T4 forbids SafeBridge names except `compat: SafeBridge` lines; T5 adds SAFEBRIDGE creator compat | T5 must mark those lines; noted for T5 dispatch |
| T4→T6 | T4 creates viewer/src/branding.js but until T6 the served root is viewer/app, so the page can't load ../src | CONFLICT |
| T6 self | "worker count via performance resource entries" can't count live workers | WEAK ASSERTION |
| T7→T1 | lint job runs bench/run.mjs --smoke defined in T1 | consistent |
| T1,T2,T3,T5,T7 self | tests vs code agree | ok |

Ruling: T4 puts branding at app/js/viewer/branding.js (classic script + module.exports guard); T6 moves it to src/ — spec layout reached in T6 anyway — cost if wrong: one extra move.
Ruling: T6 "second open resets" asserts via a debug counter the decode pool exposes (window.__dvDecodePool.liveWorkers) rather than resource timing — cost if wrong: test hook in prod code (tiny).
Task 1: dispatched (base 42bef46, implementer a830cb2c80b539990, sonnet)
Task 1: implementer DONE_WITH_CONCERNS (65f7997; concerns observational: node --test dir, pkg has no package.json -> fallback, bench/lib.mjs added); review dispatched (ab80c7a8a759bc36e)
Task 1: review: spec ❌ (sync-wasm version check reads source manifest not artifact), 1 Important
Task 1: minor (deferred): bench/lib.mjs startsWith(base) without separator (localhost bench only)
Task 1: minor (deferred): smoke doesn't assert expected stage keys exist; allFinite naming
Task 1: minor (deferred): bench timeout setTimeout never cleared
Task 1: minor (deferred): make_tomo.py bare FileNotFoundError when dcmnorm missing; run.mjs:496 readability
Ruling: (Task 1 minor 1, load-bearing for Task 2) npm test must not pick up Playwright specs — Task 2 sets "test": "node --test test/*.test.js" (Node 22 glob) and keeps specs under test/ui/*.spec.js — cost if wrong: one script edit.
Task 1: fix round 1/5 (2 addressed, 0 open; commits 65f7997..4ca7e26)
Task 1: complete (commits 42bef46..4ca7e26, review clean)
Task 2: dispatched (base 4ca7e26)
Task 2: implementer DONE (4670f17; npm test 38/38, ui 5/5); controller verified 140 app files byte-identical to SB b7e3ed3dd339 except the 2 allowed edits; Ruling: reviewer gets filtered diff (verbatim copies omitted) — cost if wrong: none, identity checked mechanically; review dispatched (af5e92c2ceff98cb6)
Task 2: ⚠️ file-set check — controller compared to SB collectAppFiles at base: identical + page/manifest/sw + 2 type:module package.json shims (expected)
Task 2: minor (deferred → Task 4): local-viewer.spec.js SafeBridge strings/paths/env var SB_UITEST_LOCAL_SHOTS
Task 2: minor (deferred): fixtures don't observe WebSocket traffic; closure.test files.length>100 magic floor
Task 2: complete (commits 4ca7e26..4670f17, review clean)
Task 3: dispatched (base 4670f17)
Task 3: implementer DONE_WITH_CONCERNS (4bd2fa3; 46/46, ui 6/6)
Ruling: multi-window station (reading-station.js) deleted per spec §10 'reading*'; multi-window was unreachable in SB local mode, so no parity loss — restoring a generic station is deferred to a later-phase plan (record in final summary) — cost if wrong: multi-window absent until then.
Ruling: MPR GPU volume now gated on mprVolumeTexture capability — consistent with capability-gating seam; WasmSource has it — cost if wrong: none for local.
Task 3: review: 1 Important (plan-mandated: warm capability has no consumer after study-warmer.js deletion; fake-remote-source header overclaims movie/warm coverage)
Ruling: warm is host-provided (SafeBridge brings its own warmer, per owner's "keep the seam only"); the capability stays in the contract list; fix = correct fake-remote-source header + PORTED_FROM/report note; no viewer-side warm consumer — cost if wrong: SafeBridge re-adds a warm trigger when adopting.
Task 3: minor (deferred): mprVolumeTexture gate only on 2D-MPR branch (3D, fusion, prefetch still request it)
Task 3: minor (deferred → phase 5/SafeBridge-adoption plan): host boot awkward (document.ready always starts local shell; startViewer has no study uid) — Task 6 DcmnormViewer.start should address
Task 3: minor (deferred): SBHooks calls not try/catch-wrapped
Task 3: minor (deferred): wasm() routes via registry (host can override); test leaks "remote" registration
Task 3: minor (deferred → phase 5): dead CSS / ToolbarMirror reading-bar id / "Save registration to study" always fails until sink
Task 3: fix round 1/5 (1 addressed, 0 open; commits 4bd2fa3..82a7b7b)
Task 3: minor (deferred): study-source.js:29-30 line wrap
Task 3: complete (commits 4670f17..82a7b7b, review clean)
Task 4: dispatched (base 82a7b7b)
Task 4: implementer DONE (3803e64; 50/50, ui 6/6)
Task 4: review: 1 Important (≈756 SafeBridge ticket numbers remain in comments; brief says remove)
Task 4: minor (deferred → phase 6 docs): help link to docs/viewer.md 404 until written
Task 4: fix round 1/5 (1 addressed, 0 open; commits 3803e64..8adc17d)
Task 4: minor (carried → Task 5 dispatch): ~8 comments garbled by the ticket sweep (gpu-volume-renderer:1449, hanging-protocol:230/758, fixtures.mjs:257, local-texture-first.test:2, viewport-controller:4232, mpr-controller:1466, registration-controller:13, bare // after onBaseSeriesChanged) + src/web/sb-website paths in test comments
Task 4: minor (deferred): ticket regex misses repeated-digit tickets (#111)
Task 4: complete (commits 82a7b7b..8adc17d, review clean)
Task 5: dispatched (base 8adc17d)
Task 5: implementer DONE_WITH_CONCERNS (e654a2b; 60/60, ui 7/7)
Ruling: SB_DISC* globals renamed without read-compat — SafeBridge patient discs are a SafeBridge product, not a dcmnorm viewer goal (spec §10 drops the disc build); local-shell disc check is SafeBridge-adoption territory — cost if wrong: dcmnorm viewer won't do the "is this the disc" check on SB discs (it still opens their files).
Task 5: minor (deferred): ~10 "SBR-1" comment mentions; old sb-local-viewer-* SW caches not cleaned; src/api/sb-api/... path comments remain
Task 5: minor (carried → Task 6): PORTED_FROM.md:42,50 say SBStudySource
Task 5: minor (deferred): storage-migrate rescans each load (dv-migrated-v1 unused); privateText duplicates textOf unwrap
Task 5: complete (commits 8adc17d..e654a2b, review clean)
Task 6: dispatched (base e654a2b)
Task 6: implementer DONE_WITH_CONCERNS (53d0110, ee3790a, e9676f8; 67/67, ui 10/10)
Ruling: close() is not full in-page teardown; second start reloads the page — acceptable for v1 (hosts start once per page); cost if wrong: SafeBridge adoption may need true teardown (note for adoption plan).
Task 6: minor (deferred → Task 7): app/sw.js precache must include ../src URLs (site build)
Task 6: minor (deferred): opfs WorkerReadable path not browser-tested; archive entries yield {kind:file} Blobs (bytes kind unused)
Task 6: review: 1 Important (host start({provider}) failure: session.opened never settles; failure swallowed into pick screen)
Task 6: minor (deferred → phase 5): plugins gating nominal (registrationStore/reporting/identity stored, no consumers; studySourceCan unused)
Task 6: minor (deferred): provider list() not truly abortable mid-walk
Task 6: minor (deferred → SafeBridge adoption): with autostart off, pick buttons visible but inert
Task 6: minor (deferred): archive entries are {kind:file} Blob slices vs spec comment suggesting bytes — update spec text in phase docs
Task 6: minor (deferred → OPFS provider work): read-only sync handle needs Chromium 121+; note in code
Task 6: minor (deferred): cleanDicom error class changed; double progress events in indexFiles
Task 6: fix round 1/5 (1 addressed, 0 open; commits e9676f8..872e0b9)
Task 6: minor (carried → Task 7): start.js header comment garbled ('opened waits…' spliced into 'supported is false…')
Task 6: minor (deferred): startViewer throwing after opened resolves rejects with uncoded error
Task 6: complete (commits e654a2b..872e0b9, review clean)
Task 7: dispatched (base 872e0b9)
Task 7: implementer DONE_WITH_CONCERNS (82dfc16; 70/70, ui 12/12 source + 12/12 built site); report file missing → controller wrote it from hand-back
Task 7: controller check: bench smoke passes but takes 3m0s — uncleared 180s Promise.race timer in bench/lib.mjs (Task 1 minor 4) keeps node alive; Ruling: promote to fix in Task 7 fix round (CI cost every run) — cost if wrong: none
Task 7: review: Approved, 0 Important
Ruling: promote Task 7 minor 1 (no check of built site vs runtime fetches) to the fix round — add a CI step running the UI specs against the built site; cheap and the only guard for closure misses — cost if wrong: ~1 min CI.
Task 7: minor (deferred): determinism test doesn't vary order; hash excludes sw.js template / HTML rewrite; unrelated start.js reflow
Task 7: fix round 1/5 (2 rulings addressed + stale comment; commit 195e2ed; smoke 0.87s)
Task 7: complete (commits 872e0b9..195e2ed, review clean)
Final review: dispatched (merge-base 98bcee6)
Final review: With fixes — 0 Critical, 4 Important, 13 Minor; ledger triage: 3 deferred minors fix-before-merge
Ruling: spec §13 claim "today's SafeBridge reads DV-written GSPS" is false (SB reader accepts SB_MEASURE only) — correct spec text now; phase 5 adds DV_MEASURE acceptance to SafeBridge's reader when it is ported back (we own both) rather than writing SB_MEASURE — cost if wrong: DV objects invisible in unpatched SafeBridge until then.
Ruling: DirectorySink must sanitise UIDs before use as path segments — added to spec §5.2 as a phase-5 requirement — cost if wrong: none now (no sink yet).
Ruling: add a host 'source' option to DcmnormViewer.start (Important 3) now rather than in phase 5 — it is the seam SafeBridge adoption depends on — cost if wrong: small API surface to revise.
Final review fix wave: dispatched (base 195e2ed)
Final review fix wave: done (195e2ed..b6bcda4; 76/76, ui 15/15, built-site 15/15); Minors #7,#8 rest,#9-12,#14,#16 left for later phases
Final review re-review: all RESOLVED; controller added source-lifecycle sentence to docs/viewer.md
Phases 3-6: owner asked to proceed with phases 3-6 using subagents (2026-12-12). Plans: 3,5,6 written in parallel; 4 after 3.
Ruling: phase 6 executes after phase 4 merges — its trim removes the Playground's WSI/MPR viewing, which the Viewer only gains in phase 4 — cost if wrong: phase 6 lands later.
Ruling: phase 5 runs in a separate worktree in parallel with phases 3→4 on viewer/design, merged back locally — cost if wrong: merge conflicts (viewer/app/index.html, bindings/wasm/src/lib.rs) to resolve.
SafeBridge backport issues filed (owner request 2026-12-12): pohcee/safebridge#1579 (GSPS aspect 1\1), #1580 (GSPS/report text ST controls + surrogate clip), #1581 (RescaleType from study's first modality). 11 candidates dropped (see scratchpad safebridge-issues.md). Continue: each new finding in ported code → verify on SafeBridge origin/main → file.
SafeBridge candidate (to verify): render/kos.js groupInstances doesn't check frame ≤ NumberOfFrames or (depending on resolveSopClass) SOP membership in the study — verify with the request validation path before filing.
SafeBridge: #1582 filed; #1580 comment (sc.js ImageComments)
