# dcmnorm Viewer: handoff (2026-12-12)

The work moved from a laptop to the claude-dev server mid-stream. This note covers what's done, what's left, and what the next session needs.

## Branches

| Branch | Head | What it holds |
|---|---|---|
| `viewer/design` | phase 3 Task 5 | Spec, all phase plans (3–6), phases 1–2 complete, phase 3 Tasks 1–5 |
| `viewer/phase5` | phase 5 Task 10 | Branched from `viewer/design` at the phase 5 plan commit; phase 5 Tasks 1–10 |

- Neither branch has been merged to `main`.
- `viewer/phase5` comes back into `viewer/design` locally after phase 5 finishes. Expect hand merges in:
  - `viewer/src/core/decode/wasm-source.js` (`addObjects`/`reloadStudyMetadata` vs the frame-index cache);
  - `bindings/wasm/src/lib.rs` (the `mod` lines);
  - `start.js`/`open-shell.js` options;
  - `viewer/test/fixtures.mjs`;
  - `Cargo.toml`/`Cargo.lock` (the phase 3 wasm-release profile overrides).
- **Commit hashes changed.** Before the first push, every commit message was rewritten to drop a session trailer; the trees are unchanged. The ledgers and reports below still name the old hashes. Map them with `commit-map-design.txt` and `commit-map-phase5.txt`: column 1 is the old hash, column 2 the new one, then the subject.

## Documents

- Spec: `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`
- Plans: `docs/superpowers/plans/2026-12-12-viewer-phase{1-2-scaffold-and-port,3-frame-apis,4-wsi,5-write-path,6-playground}.md`
- Host docs: `docs/viewer.md`; port mapping: `viewer/PORTED_FROM.md`
- `sdd/<plan>/`: the git-ignored execution state, copied here. It has each plan's ledger (`progress.md`), preflight, global constraints, task briefs and task reports.
  - Restore it with `cp -r sdd/<plan> <repo>/.superpowers/sdd/`.
  - Read `progress.md` first. It records every ruling, the carried minors and their target tasks.
- `context/`: the standing context given to implementer and reviewer subagents (`impl-p3.md`, `impl-p5.md`, `review-std.md`, `rereview-std.md`, `plan-common.md`).
  - Local paths are replaced by placeholders: `$REPO`, `$P5_WORKTREE`, `$SAFEBRIDGE`, `$SCRATCH`, `$SUPERPOWERS_SKILLS`.

## Status

| Phase | State | Next |
|---|---|---|
| 1–2 Scaffold and port | Complete; final whole-branch review done | — |
| 3 Frame APIs (`viewer/design`) | Tasks 1–5 complete and reviewed | Task 6. Carried into it: the worker frees `FrameDecoder` on teardown; never read `out` after `decodeInto` throws; fix the frame-index cache's IndexedDB `DB_VERSION` (see the phase 3 ledger's last Task 5 lines) |
| 4 WSI | Plan only | Run its preflight after phase 3 lands, then execute |
| 5 Write path (`viewer/phase5`) | Tasks 1–9 complete and reviewed; **Task 10 implemented and tested, NOT reviewed** | Review Task 10 (old range aa8246c..c73c45b; use the map), then Tasks 11–14. Task 14 carries a list of minors (see the ledger) |
| 6 Playground | Plan only | Starts after phase 4 is merged (a ruling) |

Then: merge `viewer/phase5` into `viewer/design`, run the final whole-branch review(s), and decide on integration (merge or PR).

### Results worth knowing

- **Codec speed, 8 MP 12-bit tomo frame, Chromium, median of 5 runs:**
  - HTJ2K: 187 → 116.5 ms, which meets the 120 ms gate.
  - JPEG-LS: 207 → 194 ms, which misses the gate. A ledger ruling makes the miss non-blocking.
  - How: codec crates and `dcmnorm` build at opt-level 3 in the `wasm-release` profile, and `build.sh` runs `wasm-opt -O3`. The gzipped wasm grew 9%.
  - The JPEG-LS Golomb lookup table is kept for samples of at most 8 bits.
- **Frame-index cache, 2000 files:**
  - A first open takes about the same time as with no cache.
  - A second open is 5–10% faster.
  - The big win is meant for large WSI and encapsulated files and hasn't been measured on them yet.
- **Privacy rule:** the cache stores only offsets and layout, plus a last-used time. Its keys are salted SHA-256 hashes.

## Rules the next session must keep

- **No Claude or Claude Code attribution** in commit messages or PR text: no session trailer, no co-author line, no "Generated with" line. Tell every implementer subagent this too.
- **SafeBridge is read-only.** Use `git fetch` and `git show origin/main:<path>` only.
- **SafeBridge backports.** Any fix to code ported from SafeBridge goes back to SafeBridge as a GitHub issue on `pohcee/safebridge`. Verify it on SafeBridge `origin/main` first, check for duplicates, and keep customer data, patient data and personal details out of it.
  - Filed so far: #1579 (GSPS aspect ratio), #1580 (GSPS/report text control characters and surrogate clipping; a comment adds `sc.js` ImageComments), #1581 (RescaleType taken from the study's first modality), #1582 (SC ReferencedFrameNumber on single-frame sources, and LossyImageCompression).
  - Pending: KOS `groupInstances` doesn't check frame numbers or SOP membership against the study. Verify it against the request-validation path before filing.
  - Rejected, do not file: "KOS lacks CompletionFlag/VerificationFlag". The KOS IOD has no SR Document General module.
- **Process:** subagent-driven development, one task at a time.
  - Each task gets a brief (`task-brief` script), an implementer, a task review and fix rounds, each followed by a scoped re-review.
  - Every step gets a ledger line in `progress.md`.
  - Never run two implementers on the same branch at once. Phases 3 and 5 ran in parallel only because they're on separate branches and worktrees.

## Environment notes

- `bindings/wasm/build.sh` skips `wasm-opt` when it's missing or older than v117. The release CI installs binaryen.
- After any change to Rust in `bindings/wasm`, run `npm run sync-wasm` in `viewer/`.
- `perf` was blocked on the old machine, so profiling used `node --cpu-prof`.
- `fake-indexeddb` isn't installed. IndexedDB paths are tested with a memory backend, plus one-off Chromium runs.
- Tests: `cargo test`, the CI clippy command, `cargo fmt --check`. In `viewer/`, run `npm test`, `npm run test:ui`, and the built-site UI run.
- Last green counts:
  - `viewer/design`: `npm test` 108, `test:ui` 15.
  - `viewer/phase5`: `npm test` 201, `test:ui` 35.
- Known pre-existing issue: wasm32 clippy reports dead code in `dcmnorm-jpeg`.
