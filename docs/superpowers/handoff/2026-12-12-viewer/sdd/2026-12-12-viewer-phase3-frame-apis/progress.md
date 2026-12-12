# SDD ledger — plan: docs/superpowers/plans/2026-12-12-viewer-phase3-frame-apis.md
Runs on viewer/design in $REPO (main checkout, ruling from phases 1-2 ledger); phase 5 runs in parallel in worktree ../dcmnorm-viewer-p5 (branch viewer/phase5).
Ruling: IndexedDB frame-index cache holds offsets/pixel layout only (no header/metadata, SHA-256 key incl. relative path) — privacy for a public viewer — cost if wrong: ≈430 ms header re-parse per open of a 25k-item WSI.
Ruling: G1/G2 (≤120 ms tomo frame) may miss; a recorded miss does not block the phase; SIMD is the next lever — cost if wrong: perceived tomo latency until then.
Ruling: volumes and mixed-rescale stacks build frame by frame (new Task 8); whole-file 1 GiB cap only for no-meta/deflated/no-PixelData/unlocatable frames — cost if wrong: extra wasm surface (planVolume, packStoredLayers, finishVolume).
Preflight: 30 pair rows, 12 task rows, 20 findings (14 material) in preflight.md.
Ruling: accept all 20 preflight proposed rulings as written in preflight.md; plan author amends the plan text before Task 1 — cost if wrong: re-amend a task.
Ruling: F11 wasm-opt — T4 measures -Os/-O3 variants with the npm `binaryen` package's wasm-opt (scratch install, not a repo dependency); CI/build.sh unchanged unless the result says ship it — cost if wrong: variant numbers not reproducible in CI.
Ruling: F4/F5 G6 redefined as first frame ≤ measured single-frame decode + 50 ms (not G1+50) — consistent with Decision 10 — cost if wrong: weaker gate.
Task 1: dispatched (base eeeed49)
Phase 4 plan committed (8bb37fb); Ruling: phase 4 preflight runs after phase 3 lands (it checks the plan against phase 3's real code) — cost if wrong: later start of phase 4.
Task 1: implementer DONE_WITH_CONCERNS (fede301; frame_index 15/15, dcmnorm 503/503, clippy/fmt clean); departures: from_reader_deferring; EOT/BOT fragments count approximate; YBR_FULL_422 = 2 samples/px
Task 1: review: Needs fixes — 1 Important (unbounded NumberOfFrames → huge alloc/overflow/panic; read_at pre-allocates len)
Ruling: deviations accepted — from_reader_deferring (necessary), YBR_FULL_422 2 spp (correct), approximate EOT/BOT fragments count (bench-only consumer; caveat to plan Interfaces in T3/T12 docs)
Ruling: promote T1 minors 1 (scan fragment memory cap), 2 (bound walk by defined length), 4 (TS path tests) into fix round — hostile files are opened in a browser; wasm OOM is fatal — cost if wrong: small extra work.
Task 1: minor (deferred): JPEG XL frame markers; DICM-without-preamble → whole-read path
Task 1: fix round 1 implemented (c547d98; frame_index 23/23, dcmnorm 511/511)
Task 1: fix round 1/5 (5 addressed, 0 open; commits fede301..c547d98)
Task 1: minor (carried → Task 2): fixed frames ceiling (e.g. 2^22) independent of value length — 1×1 native frames amplify ~32× file size in frame_values/spans; dedicated ReadError variant / stable code for impossible NumberOfFrames so the wasm layer (Task 3) can map it
Task 1: complete (commits eeeed49..c547d98, review clean)
Task 2: dispatched (base c547d98)
Task 2: implementer DONE_WITH_CONCERNS (a7e3dd3, 79de885; dcmnorm 519/519, frame_ 103); fixture substitutions + error-mapping choices noted
Task 2: review: Approved (0 Critical/Important)
Task 2: minor (carried → Task 4): RGB equivalence should iterate all colour fixtures (JPEG lossless .70, JPEG-LS colour, J2K no-MCT YBR, HTJ2K 8-bit grey, LayoutMismatch fallback, native signed 8-bit, planar YBR); assert mismatched == ["dx2.dcm"] + legacy-route check; reject RLE/no-MCT J2K YBR_FULL_422 up front or document; single_frame_part10 multi-item/BE tests; assert BE transcode TS
Task 2: minor (carried → Task 3): Codec from FrameDecoder::new() is terminal (worker must not retry legacy); doc header failure → BadSpan
Task 2: minor (deferred): dx2-class files (precision > BitsStored) on fast route — needs corrected BitsStored in TextureMeta (pohcee/dcmnorm#29)
Task 2: complete (commits c547d98..79de885, review clean)
Task 3: dispatched (base 79de885)
Task 3: implementer DONE (163e1a4; wasm-frames 11/11, npm test 87/87); unsupported:* prefix routing accepted
Task 3: review: Approved
Task 3: minor (carried → Task 4): window bound 1.6e7 vs "16 MiB" message (use 16777216); u64→f64 invariant comment; decodeInto doc: Int16Array view needs byteOffset/alignment
Task 3: minor (carried → Task 6): worker frees FrameDecoder on teardown; never rely on the out buffer after decodeInto throws
Task 3: minor (deferred): read() error cause lost (message kept); async read untested; useOffsetTables:false on BOT file untested
Task 3: complete (commits 79de885..163e1a4, review clean)
Task 4: dispatched (base 163e1a4)
Task 4: implementer DONE_WITH_CONCERNS (8eb5f81, d0547fc; HTJ2K 179→127 ms Node / ~114 Chromium; JPEG-LS 213→200 / ~190; gz wasm +9%; opt-level 3 + wasm-opt -O3 via build.sh)
Ruling: JPEG-LS miss of the 120 ms tomo gate (≈190–200 ms) is recorded, not blocking — per earlier ruling G6 = measured decode + 50 ms; tomo scrolling relies on prefetch — cost if wrong: JPEG-LS tomo first-frame feels ~80 ms slower than target.
Task 4: review: Needs fixes — 1 Important (JPEG-LS LUT removal unmeasured on 8-bit; crate README LUT claims/bench table stale)
Task 4: fix round 1 implemented (409ed6e; LUT kept for ≤8-bit; Chromium HTJ2K 116.5 ms n=5, JPEG-LS 194.4)
Task 4: fix round 1/5 (5 addressed, 0 open; commits d0547fc..409ed6e)
Task 4: note: 12-bit JPEG-LS effect mixed (dx -9%, tomo +3.9%); gate miss stands per ruling
Task 4: complete (commits 163e1a4..409ed6e, review clean)
Task 5: dispatched (base 409ed6e)
Task 5: implementer DONE_WITH_CONCERNS (74775a4; 101/101, ui 15/15 src+site; real-IDB check cached 19+1)
Task 5: review: Needs fixes — 1 Important (per-file awaited IndexedDB transactions on the open path)
Ruling: promote minors 2 (staleness guard on cache hit, incl. index version), 3 (indexedDB detection throws → open fails), 5 (no-leading-item label) and a per-profile random salt in the key into fix round 1 — wrong pixels / failed opens / profile privacy are user-visible — cost if wrong: small extra work.
Task 5: fix round 1 implemented (d889d9e; 108/108, ui 15/15 src+site; 2000-file first open 6922→700 ms, second 638–677, cache off 689–777)
Task 5: fix round 1/5 (9 addressed, 0 open; commits 74775a4..d889d9e)
Task 5: minor (carried → Task 6, NOT STARTED): idbBackend opens with fixed DB_VERSION=1 but its repair path bumps to db.version+1 → later open(name,1) VersionError → cache off forever for that profile (dev/bench profiles that ran 74775a4). Fix: versionless open, bump only when stores/index missing; or fall back on VersionError. Also: fold the 8/12-byte element read into one read in cachedStructureHolds (optional); docs: clearFrameIndexCache isn't immediate while a study is open (late puts under old salt, harmless).
Task 5: complete (commits 409ed6e..d889d9e, review clean; 1 new minor carried)
HANDOFF 2026-12-12: work moving to claude-dev server; no new dispatches after this line. Commits must carry NO Claude attribution (user instruction) — history rewritten to drop Claude-Session trailers before first push.
