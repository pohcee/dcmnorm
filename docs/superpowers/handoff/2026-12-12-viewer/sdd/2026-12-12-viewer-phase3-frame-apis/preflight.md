# Phase 3 plan pre-flight conflict scan

Plan: docs/superpowers/plans/2026-12-12-viewer-phase3-frame-apis.md. Spec: 2026-12-11-browser-viewer-design.md.
Scanned on branch viewer/design (clean). The phase 5 worktree ($P5_WORKTREE) holds only its plan so far, so
the merge analysis is against `docs/superpowers/plans/2026-12-12-viewer-phase5-write-path.md`.
Verified by running: `node --test test/*.test.js` in viewer = 76 pass (matches the plan's "76 existing tests").

## A. Pair table (shared file or interface)

Status: OK = agree, DIS = disagree (see finding), GAP = unspecified.

| # | Tasks | Produces vs consumes | Status |
|---|---|---|---|
| 1 | T1 -> T2 | `index_frames` spans (native: raw frame; encapsulated: starts at FFFE,E000) vs `FrameDecoder::decode_into` span rules (must start with item tag, native exactly frame_len); `PixelFacts` struct identical | OK |
| 2 | T1 -> T3 | Rust `FrameIndex` (pixel_data_offset Option, spans Vec<(u64,u64)>, unsupported &'static str) vs TS `FrameIndex` (-1, Float64Array, string) | OK |
| 3 | T2 -> T3 | `frame_decoder_support -> Result<(),&str>` vs TS `{supported, reason}`; Display strings `unsupported: / bad frame span: / output size` vs test regexes; `single_frame_part10(header, frame_index, span, facts)` vs `singleFrameObject(header, frameIndex, span, pixel)` | OK |
| 4 | T3 -> T5 | wasm `indexFrames(source, {window, useOffsetTables})` vs header op `{items, window?}`: no `useOffsetTables`, so nothing can re-index with offset tables off | DIS (F6) |
| 5 | T5 -> T6 | `CachedFrameIndex`, `pixelDataOffset`, file `{id, readable}`; `frame` op request fields (span, pixel, values, pixelDataOffset) | OK |
| 6 | T6 -> T7 | T6 deletes `frameTexture`, the whole-file cache (`wholeBytes`, `frameSource`), but wasm-source.js still sends `frameTexture`/`stackTexture`, and the worker's `stackTexture`/`histogram`/`exportFrame` still call `wholeBytes`/`frameSource` until T7/T8 | DIS (F1) |
| 7 | T7 -> T8 | T7 test needs a stack with slopes [1,2]; `F.enhancedVolume(... slopes?)` is added in T8 | DIS (F2) |
| 8 | T6 -> T8 | `sharedRescale`, `assembleStack`, `stackMeta` consumed by `_imageStackTexture`/`_volumeTexture`; `stackPack` `contentKind` | OK |
| 9 | T8 -> T9 | T8 Playwright asserts `window.__dvSource.stats.wholeReads`; `__dvSource` does not exist (grep: only `__dvDecodePool`) and T9 is where it is "added if absent" | DIS (F3) |
| 10 | T5 -> T7 | `stats.frameIndex {cached, scanned}`, instance `frameIndex`; `wholeReadMaxBytes` option vs header msg (`maxInMemoryBytes` today, plan header op lists no whole-read key) and frame op (uses constant `WHOLE_READ_MAX_BYTES`) | DIS (F7) |
| 11 | T7 -> T9 | `stats.routes {imagedecoder, bitmap, wasm, legacy}` vs spec assertions `routes.imagedecoder`, `routes.wasm` | OK |
| 12 | T3 -> T4 | `frame-node.mjs` uses `indexFrames`/`decodeInto`; Step 4 uses `frame-node.mjs --dump`, which the Files usage line does not define | GAP (F11) |
| 13 | T4 -> T10/T11/T12 | JSON keys `baseline/chosen`, dataset names. make_tomo.py writes tomo_raw/j2k/jls/rle only; results JSON names are `tomo_1.2.840.10008.1.2.4.201.dcm`, `native.dcm` etc. | DIS (F4) |
| 14 | T10 -> T12 | gates G1-G8 vs "Expected: G3-G8 PASS" and Decision 10 (G1/G2 non-blocking). G6 first = G1 + 50 ms | DIS (F5) |
| 15 | T4 <-> T11 (build.sh, Cargo.toml) | T11 profile `wasm-release-simd inherits wasm-release` after T4 overrides; build.sh `OUT_DIR` is hard-coded `pkg` (T11 needs it parametrised) | OK (needs one line) |
| 16 | T1 <-> T2 (streaming_transcode.rs) | T1 moves "EOT/BOT-to-fragment mapping" out of `compute_frame_fragment_ranges`; T2 moves `SingleFramePixelDataObject`/`FrameDecodeMeta` | OK on files; T1 part DIS (F8) |
| 17 | T1/T2/T8 <-> render.rs, volume.rs, io.rs | pub(crate) list: `functional_group_numeric_value` (private, ok), `ybr_to_rgb`, `ybr_rct_to_rgb` (private, ok), `resolve_default_window`/`resolve_grayscale_invert` (already pub(crate), ok); `extract_file_header`, `plan_volume_from_headers`, `frame_geometry` (private, ok). T2's "J2K MCT/component helpers in render.rs" are in io.rs, `pub(super)`, take `(object, frame_index)` | DIS (F10) |
| 18 | T3 <-> T8 (frames.rs) | T3 TS section "exactly" PixelFacts/FrameValues/FrameIndex + 4 fns; T8 appends volume types | OK |
| 19 | T5 <-> T9 | IDB `dcmnorm-viewer` / store `frame-index` agrees with test | OK |
| 20 | T3 tests <-> viewer fixtures | `transcodedMultiframe(wasm, ts)` over `mrMultiframe` (3x24x20 u16, exists); `wasm.transcode` exists (lib.rs:1817); `exportFrameTexture(Rgb)` exist | OK |
| 21 | T3/T6/T9 tests <-> repo `test/files` | JS tests read `sc_jpeg_baseline.dcm`, `wsi.dcm`, `sc_jpeg_dcmtk_*`; no helper in `fixtures.mjs` (only bench/lib.mjs has REPO paths); Task 9 says "JPEG fixtures copied from test/files" | GAP (F12) |
| 22 | T1 tests <-> test_support.rs | `per_frame_values` "slopes 1, 2, 3" vs `write_synthetic_enhanced` slope `1 + k/8`, intercept `-50k`, returns a `PathBuf` (file on disk), native only | DIS (F9) |
| 23 | T2 tests <-> test/files | "grey `htj2k_conformance/*`": those are raw `.j2k` codestreams (README), not Part 10, so `index_frames` can't take them | DIS (F10) |
| 24 | T8 Rust tests <-> test_support.rs | `pack_stored_layers_matches_quantize` "write_synthetic_stack with intercepts [-1024,-1000,...]": `write_synthetic_stack(stack, phantom)` has no per-file rescale. Only the enhanced writer varies rescale | GAP (F9) |
| 25 | T5 test `no ceiling on opening` <-> fixtures memEnv | needs a `test-virtual` readable kind and a synthesising `syncSource`; `memEnv` is in `fixtures.mjs`, which is not in T5's Files list | GAP (F12) |
| 26 | T3 vs P5 `bindings/wasm/src/lib.rs` | P3 `mod frames;`, P5 `mod registration;` + `pub use` in the same `mod` block (lines 3-5) | textual conflict, trivial (F13) |
| 27 | T5/T7 vs P5 `wasm-source.js` | P3 rewrites ctor opts, `_build`, `this.maxInMemoryBytes`; P5 adds `LOCAL_CAPABILITIES` entry + `addObjects` which per P5 plan calls the public `indexFiles(..., {readHeaders})` where `readHeaders` posts a `header` job (today with `maxInMemoryBytes`) | partial (F13) |
| 28 | T5 vs P5 `file-index.js` | P5: "no other file-index.js internal touched". P3 puts `frameIndex` on instance records in `_build` (wasm-source), but the records are created in `indexFiles` (file-index.js); addObjects' records would lack `frameIndex`/`size`/`lastModified` | DIS (F13) |
| 29 | T5/T8 vs P5 `start.js`/`open-shell.js` | P3 adds `frameIndexCache`, `wholeReadMaxBytes` to `DcmnormViewer.start` and the `DVStudySource.wasm` call; P5 adds `sink`/`identity` there | textual conflict (F13) |
| 30 | T3/T8/T12 vs P5 `fixtures.mjs`, `local-wasm-source.test.js`, `docs/viewer.md`, `study-store.js` | both append exports/tests at file ends; study-store hunks differ (`STACK_UNSUPPORTED_CODES` vs `reloadStudyMetadata`) | textual only (F13) |

## B. Per-task self-consistency

| Task | Check | Result |
|---|---|---|
| T1 | tests vs code; Interfaces | `per_frame_values` wrong expectations (F9). Fragment contents of `encapsulated_part10` unspecified, but `scan_groups_by_soi` and `wrong_bot_falls_back_to_scan` (multi-fragment) need SOI-led fragments. Files list moves `compute_frame_fragment_ranges` mapping, but the algorithm never calls it (F8). EOT span `8 + eot_len[i]` is only right for one-fragment frames (F8) |
| T2 | tests vs code | conformance `.j2k` unusable; "five `sc_jpeg_dcmtk_ybr_*`" glob = 5 ybr files, while 6 `sc_jpeg_dcmtk_*` exist (cr extra); J2K MCT helper takes an object (F10). `decode_codestream` JPEG-LS returns `Vec<u8>` (copy into `out`; acceptable) |
| T3 | tests vs code | `indexFrames reads the header and windows only`: fixture is a few KB, so the "<= header + 4 MiB + 64 KiB" bound is vacuous (Rust test `window_reads_are_bounded` carries the real check). Rest consistent |
| T4 | files vs steps | `--dump` undefined; wasm-opt not installed here and not in lint.yml (F11); codec crate list omits `j2k-codec-math`, `j2k-types`, `j2k-profile` |
| T5 | files vs tests | `memoryBackend`/`idbBackend` exported but not in "Interfaces for later phases"; record shape in Produces omits existing `sop`, `series` (file-index.js:160); `fixtures.mjs` not in Files; header op lacks `useOffsetTables` and whole-read limit |
| T6 | files vs steps | deletes ops still in use (F1). Step 7 maps `bad frame span` -> `FRAME_SPAN_INVALID` but no task consumes it (F6). Per-worker decoder Map keyed `JSON.stringify(pixel)` fine |
| T7 | tests vs deps | mixed-slope fixture from T8 (F2); `defaultWorkerCount` tests 22/4/2/undefined -> 8/2/1/1 correct against current default `n=2` for undefined |
| T8 | files vs tests | `__dvSource` (F3); volume of instances with `frameIndex == null` (deflated / no File Meta / no Pixel Data) undefined (F7); Rust `VolumeFramePlan` and `StoredLayers` structs not specified though TS types are; test intercepts (F9) |
| T9 | tests vs interfaces | `window.__dvSource` "already exposes": false (F3). Canvas-centre `readPixels` vs image coordinate (F12). Six, not five, dcmtk files |
| T10 | files vs gates | lib.mjs `startsWith(base)` confirmed at line 26. Gate dataset names (F4); `smoke` keys listed fine |
| T11 | files vs steps | build.sh `OUT_DIR`; `DV_WASM_DIR` support in `fixtures.mjs` is listed. lint.yml viewer job exists (line 61). OK |
| T12 | spec deltas | Delta list incomplete (F9b below as F14) |

## C. Spec and Global Constraints contradictions

- Spec 5.2: "Forced to wasm when ... an ICC profile can't be applied in the shader". Plan sends ICC colour (any codec, incl. JPEG) to a new "legacy" route. Not in the spec and not in Task 12's delta list (F14).
- Spec 7.2: "FrameDecoder built once from that header"; plan builds from `PixelFacts` (Decision 2). Not in Task 12's delta list (F14).
- Spec 7.1: "Reuses `compute_frame_fragment_ranges`" vs plan algorithm that does not (F8).
- Spec 7: no `planVolume`, `packStoredLayers`, `finishVolume`, `singleFrameObject`, `frameDecoderSupport`; plan adds them (needs delta, F14). Spec 7 also says each addition gets a `bench/` case; the volume exports have none.
- Spec 3/4/5.2 cache wording: handled by the plan's own delta (OK).
- Spec 11 phase 3 "1 GiB ceiling removed" vs plan's four remaining whole-read classes (documented, acceptable, but the delta should say so).
- Spec 13 / 7.2 target <= 120 ms vs Decision 10 (non-blocking); explicit owner-visible deviation, OK if the owner accepts it (F5).
- Global Constraints "Textures never gzipped" consistent. Worker count consistent.

## D. Real-code existence check

Found as named: `src/dicom_io/{streaming_transcode,render,volume,texture_export,test_support,io,jpeg_ls}.rs`; `compute_frame_fragment_ranges` (streaming_transcode.rs:1001, takes `&DefaultDicomObject, &[u32], &[FragmentLocation], usize`); `SingleFramePixelDataObject`, `FrameDecodeMeta` (private, streaming_transcode.rs:794/817); `read_dicom_reader_for_frame` (render.rs:1643, uses `from_reader_until_pixel_data` + `read_preamble(Always)`); `functional_group_numeric_value`, `apply_modality_lut`, `ybr_to_rgb`, `ybr_rct_to_rgb`, `try_decode_single_frame_object`, `normalize_decoded_render_attributes`, `decode_frame_grayscale_values`, `decode_frame_texture_rgb_values`; `extract_file_header`, `plan_volume_from_headers`, `frame_geometry`, `build_volume_from_bytes`, `deshear_if_needed`; `quantize_parts_with_stats`, `pack_volume_texture`, `pack_frame_stack_texture`; `write_synthetic_enhanced`, `write_synthetic_stack`; `ReadError` (types.rs re-export); `JsRandomAccess` + `MAX_READ = 16 MiB` (dataset.rs); wasm `exportFrame*`, `exportVolumeTexture`, `transcode`, `renderFrame`; `htj2k::decode_into`; `j2k_codestream::uses_mct(&[u8])`; `TransferSyntaxRegistry` (dcmnorm-transcode); `crates/dcmnorm-jpegls/src/decode.rs` and `tests/`; viewer `readFileHeader`, `DEFAULT_MAX_IN_MEMORY_BYTES`, `encapsulatedComplete`, `headerFacts`, `toSyncSource`, `histogramFromValues`, `toTextureResponse`, `STACK_UNSUPPORTED_CODES` (study-store.js:126), `_decodeRgbSamples`, `uploadFrameTextureRgb`, `uploadFrameTextureAuto`, `pendingCount`, `defaultWorkerCount`, `createWasmSource`, `FRAME_STACK_MIXED`, `createSyncAccessHandle`, all wasm-source members and methods the plan lists, `.github/workflows/{lint,release}.yml`, `docs/viewer.md`, `viewer/scripts/build-site.mjs`.

Misses / mismatches:
- `window.__dvSource`: absent (F3).
- `frameIndexCache`, `clearFrameIndexCache`, `LOCAL_OPFS_UNSUPPORTED`, `test-virtual`: new, as planned.
- J2K MCT/component helpers: in `io.rs`, `pub(super)`, object-based (F10).
- `htj2k_conformance/*`: raw codestreams (F10).
- `docs/local-viewer.md` (cited in comments of viewer src): does not exist; `docs/viewer.md` does. Pre-existing stale refs; Task 12 touches docs/viewer.md only.
- Tomo HTJ2K generator: absent from make_tomo.py (F4).
- `wasm-opt`: not installed on this machine (`which` empty); not in lint.yml (only release.yml installs binaryen) (F11).

Rust feasibility:
- J2K/HTJ2K decode: crate `dcmnorm-jpeg2000` over `j2k 0.15`. `htj2k::decode_into(codestream, out, bytes_per_sample, components, w, h)` writes into a caller buffer, but returns `LayoutMismatch` for mixed depth, subsampling, depth > 8*bps, or wrong dims; the plan does not say the fallback (use the registry decode and copy). Classic J2K has no decode-into; goes through the registry reader (Vec, then copy).
- JPEG-LS: `jpeg_ls::decode_codestream(&[u8], rows, cols) -> Result<Vec<u8>, String>` (src/dicom_io/jpeg_ls.rs, feature `jpeg-ls-codec`, on for wasm). No decode-into; one extra 16 MB copy per frame, acceptable.
- Per-crate opt-level: possible. Root `Cargo.toml` is the workspace root and defines `[profile.wasm-release]` (opt-level "s", thin LTO, 1 CGU); `[profile.wasm-release.package.<name>] opt-level = 3` is valid for custom profiles. Names in Cargo.lock: j2k, j2k-codec-math, j2k-core, j2k-native, j2k-profile, j2k-types, dcmnorm-jpeg2000, dcmnorm-jpegls, dcmnorm-jpeg, dcmnorm-transcode.
- `perf` and `dcmnorm` on PATH, numpy/pydicom importable, wasm32 target and wasm-bindgen present. Missing: wasm-opt.

## E. Test feasibility (fixtures)

- Multi-frame HTJ2K volume for Playwright (T8): `F.enhancedVolume` does not exist; plan gives its signature and says "an Enhanced CT-like multi-frame with per-frame positions". Feasible with the existing `doc`/`el` helpers + `wasm.transcode(.., .4.201)`; the Rust `write_synthetic_enhanced` is not reachable from JS. Not specified how positions, orientation, per-frame rescale are written (shared vs per-frame groups). Needs ordering fix (F2, F3).
- JPEG colour (T9): `test/files/sc_jpeg_baseline.dcm` and six `sc_jpeg_dcmtk_*` exist; need a JS path helper (F12).
- Tomo files (T4/T10-12): need `python3 bench/make_tomo.py` (deps OK here); no HTJ2K output (F4).
- Existing 76 node tests pass; Playwright not run.

## F. Findings with rulings

Material (block or reshape tasks):

F1. T6 deletes ops and the whole-file cache that wasm-source.js and the remaining worker ops still use until T7/T8, so T6 Step 4 (`npm test`) cannot pass.
  Ruling: T6 only adds the `frame` op and keeps `frameTexture`, `stackTexture`, `histogram`, cache. T7 deletes `frameTexture` and `exportFrame`'s whole-file path once `_imageTexture` and `_histogram` move; T8 deletes `stackTexture`, `volumeTexture`, FILE_CACHE_*. Cost if wrong: the T6 implementer stalls or "fixes" red tests by reverting the deletion, ad hoc.

F2. T7 test "slopes [1,2] fails FRAME_STACK_MIXED" needs a fixture T8 adds.
  Ruling: move `enhancedVolume` (fixtures.mjs) into T7, or give T7 an inline 2-file stack with different RescaleSlope (cheap via `makeLocalFixtures` helpers). Cost: T7 test cannot be written.

F3. T8 Playwright test uses `window.__dvSource`, which only T9 adds.
  Ruling: add the `__dvSource` debug handle (open-shell.js, beside `__dvDecodePool`) to T7 Files (T7 already adds `stats.routes`). Cost: T8 red or the implementer widens scope silently.

F4. Bench data and gate names do not line up. make_tomo.py writes `tomo_raw/j2k/jls/rle.dcm` (no HTJ2K), but G1, G6, T4's baseline table and T11 ("four tomo files") need HTJ2K; the recorded results JSON uses `tomo_<ts-uid>.dcm`/`native.dcm` and slide level basenames (`4_1`, `DCM_0.dcm`, `000005.dcm`; not unique across slides), so "dataset names as fetch-slides.sh / make_tomo.py write them" is false and `gates.mjs --baseline` cannot match them.
  Ruling: T4 Files gains `viewer/bench/make_tomo.py` (add `tomo_htj2k.dcm`, ts .4.201, and say which names the gates use) and T10 states the dataset selector for G3-G5, G8 (slide directory + largest file, or a `dataset` field `run.mjs` writes into each result). Cost: G1/G6 show MISSING forever; owner report incomplete.

F5. G6 `first <= G1 + 50 ms` is unreachable by the plan's own numbers (HTJ2K frame decode ~206 ms at opt-level 3, Decision 10), yet T12 Step 2 expects G3-G8 PASS and only G1/G2 are non-blocking.
  Ruling: define G6 first as `measured decode_framedecoder.mean + 50 ms` (or an absolute 350 ms), and make G6 non-blocking whenever G1 fails. Cost: guaranteed FAIL at T12 and an unclear stop rule.

F6. Stale/wrong spans have no handler. `FRAME_SPAN_INVALID` is documented as "re-index with useOffsetTables false", T6 emits it, no task re-indexes. The header op has no `useOffsetTables`. T5's stale check only tests the `E0 7F 10 00` tag, which catches nothing for native files (a stale native span decodes plausible garbage).
  Ruling: T7 `_frame` catches `FRAME_SPAN_INVALID` once per file, re-runs the header op with `{items:[...], useOffsetTables:false, ignoreCache:true}`, replaces `instance.frameIndex` and the cache entry, retries the job. Add `useOffsetTables`/`ignoreCache` to the header op in Interfaces. Accept that native stale-cache detection is size+mtime only (state it). Cost: Review Focus 1-2 are claims without code; wrong BOT = user-visible error.

F7. Whole-read plumbing and no-span instances. (a) `wholeReadMaxBytes` is a host option, but header msg and `frame` op carry no limit (frame op uses the constant). (b) After T8 removes `volumeTexture`/`stackTexture`, an instance with no frame index (deflated, no File Meta, no Pixel Data, bitpacked, ambiguous fragments) in a volume/stack has no path: `volumePlan` needs `pixelDataOffset`, which only indexed files have. Today such CT series build volumes via `readWhole`.
  Ruling: (a) add `wholeReadMaxBytes` to header, frame and volumePlan messages (keep `maxInMemoryBytes` accepted). (b) say explicitly: such slices go through a no-span `frame` job (`exportFrameTexture`, whole read, counted in `wholeReads`) and `volumePlan` accepts `{id, readable}` with `pixelDataOffset: null` meaning "worker reads whole file once". Alternative: VOLUME_UNSUPPORTED, which must then be written in Global Constraints. Cost: silent regression for old no-meta/deflated series (`nometa*.dcm`, `deflated.dcm` exist in test/files).

F8. T1 EOT/BOT. (a) The `compute_frame_fragment_ranges` move is vestigial: it needs a full `&[FragmentLocation]` list and the object, but BOT/EOT mode deliberately does not enumerate fragments, and the scan path groups by markers. (b) `span = (first_item + eot[i], 8 + eot_len[i])` assumes EOT length is one item's value; for a multi-fragment frame it is wrong or short, and no test covers EOT with multi-fragment frames.
  Ruling: drop the refactor (leave streaming_transcode's function alone; update spec 7.1 wording in T12), or say exactly where it is called. For EOT, compute `end` from the next frame's offset (or the delimiter for the last) and use `eot_len` only as a cross-check; add `eot_multi_fragment_spans`. Cost: wrong spans on real EOT files (then FRAME_SPAN_INVALID loops via F6).

F9. T1/T8 Rust tests don't match the writers. `write_synthetic_enhanced` writes slope `1 + k/8`, intercept `-50k` (so slopes are 1, 1.125, 1.25), returns a file path, native only; `write_synthetic_stack` has no per-file rescale.
  Ruling: T1 `per_frame_values` expects `[1, 1.125, 1.25]` and `[0, -50, -100]` (read the file with std::fs). T8 `pack_stored_layers_matches_quantize` uses the enhanced writer (already mixed) or T8 adds a `rescale: impl Fn(usize)->(f64,f64)` parameter to a new test_support helper. Cost: tests fail for the wrong reason on first run.

F10. T2 fixtures/helpers. (a) `htj2k_conformance/*.j2k` are raw codestreams, so `matches_legacy_grayscale` can't include them. (b) The J2K MCT/component helpers are `pub(super)` in io.rs and take `(object, frame_index)`, while FrameDecoder has only a codestream; `j2k_codestream::uses_mct(&[u8])` exists.
  Ruling: (a) drop them, or wrap one in a Part 10 via the transcoder (`ds0_ht_02_b11` 64x126 grey is a usable HTJ2K test). (b) use `j2k_codestream::uses_mct(codestream)` directly and say that `io.rs` helpers stay untouched. Also: glob `sc_jpeg_dcmtk_ybr_*` = 5, plus `sc_jpeg_dcmtk_cr.dcm`; fix "five" in T9. Cost: compile-time rework only.

F11. T4 tooling. wasm-opt is not installed here and lint.yml's viewer job has none (only release.yml installs binaryen), so "-Os" vs "-O3" variants and "the vendored build" baseline are not reproducible as written; the vendored wasm (11.3 MB) was built without wasm-opt on this machine. `frame-node.mjs --dump` is used but not specified. Crate list (a) omits `j2k-codec-math`, `j2k-types`, `j2k-profile`.
  Ruling: T4 Step 0: install binaryen (version from release.yml) or record that variants run without wasm-opt and gate on the CI-equivalent build; define `--dump <out>`; add `j2k-codec-math` to variant (a). The 115% size rule must compare like with like (both with or both without wasm-opt). Cost: baseline numbers that don't reproduce in CI.

F12. Test infrastructure gaps. (a) No JS helper to read repo `test/files` from `viewer/test` (T3, T6, T9); add `F.repoFile(name)` to fixtures.mjs (relative `../../test/files`) and note the Playwright server needs to serve it, or copy bytes via `page.evaluate`. (b) T5 `no ceiling on opening` needs a `test-virtual` readable and a synthesising `syncSource` in `memEnv` (fixtures.mjs); list it in T5 Files. (c) T9 on-screen colour test: `gl.readPixels` after the frame needs `preserveDrawingBuffer` or a read inside the render task, and "the same image coordinate" depends on fit/zoom/filtering; use the frame texture bytes (via the `frame` result or a debug hook) for the +-2 comparison and keep one canvas "non-blank" check. (d) T3 "reads only header+windows" test is vacuous at KB size; give the counting source a large virtual native file (reuse T5's synthetic 3 GiB source). Cost: flaky or vacuous tests.

F13. Phase 5 merge is not mechanical in these places (everything else is textual-adjacent only):
  1. file-index.js/`indexFiles`: P5's `addObjects` calls public `indexFiles(new FileListProvider(files), {readHeaders})` and forbids touching other internals. P3 attaches `frameIndex` in `_build`, so addObjects records would lack `frameIndex`/`size`/`lastModified` (works through the no-span path, but silently slower and `stats.frameIndex` wrong). Ruling: P3 attaches `frameIndex` to the instance record inside `indexFiles` (from the header result), so any `readHeaders` caller gets it; `_build` only adds the cache lookup around its own `readHeaders`.
  2. `this.maxInMemoryBytes` is used by `_build`'s header call, `_file` (329) and volume (614). Ruling: keep `this.maxInMemoryBytes` as a property alias of `wholeReadMaxBytes`, and make the header op accept both `maxInMemoryBytes` and `wholeReadMaxBytes`, so a P5 call that still sends `maxInMemoryBytes` keeps working.
  3. `DcmnormViewer.start` options and the `DVStudySource.wasm(...)` call in start.js/open-shell.js: both phases add option plumbing in the same lines. Ruling: expect a hand merge; whichever lands second rebases by union.
  4. lib.rs `mod` lines, fixtures.mjs / local-wasm-source.test.js tails, docs/viewer.md: trivial textual conflicts.
  5. Note the instance record docs in T5 omit `sop`, `series`, which `addObjects` relies on; keep them.
  Cost if wrong: P5 lands, saved GSPS/KOS objects decode through the whole-read path, or `addObjects` throws on missing `frameIndex`.

F14. Spec deltas incomplete in Task 12 (spec is binding): add rows for 5.2 (ICC colour takes a legacy single-frame route in the 2D viewer, not wasm), 7.2 (FrameDecoder from `PixelFacts`, not a header), 7.1 (no reuse of `compute_frame_fragment_ranges` if F8 ruling stands), 7 (new exports `frameDecoderSupport`, `singleFrameObject`, `planVolume`, `packStoredLayers`, `finishVolume`), 11 (the ceiling stays for four classes). Cost: spec and code diverge silently; later phases cite the spec.

Minor:
F15. `image2dMeta` must match `exportFrameTexture`'s meta field for field; if a file has no WindowCenter/Width the legacy export may derive a default window from the data; `image2dMeta` has only `values`. Ruling: fixtures chosen must carry a window, or the test lists `defaultWindow*` as "absent" explicitly; state in T6 what the meta holds when VOI is absent.
F16. T5 parses the header twice per scan (index_frames and `readJson`), so open costs about 2x the 430 ms figure in the new spec 5.2 bullet. Ruling: use `index.header` for `readJson` (plan already says so) and word the spec delta "about 430-900 ms".
F17. `htj2k::decode_into` can return `LayoutMismatch`; say FrameDecoder falls back to the registry decode and copies. Cost: a codestream with odd layout fails instead of decoding.
F18. Interfaces block omits `memoryBackend`/`idbBackend`, `wholeReadMaxBytes` on ops, `FrameIndex.header` caveat (not cached). Add.
F19. `docs/local-viewer.md` cited in viewer src comments does not exist (pre-existing); T12 could retarget them to docs/viewer.md while it edits the files anyway (T5/T6/T7 touch these headers).
F20. T9 OPFS test and `LOCAL_OPFS_UNSUPPORTED`: `TypeError` mapping only fires on pre-121 Chromium, so untestable in CI; add a unit test with a stub handle whose `createSyncAccessHandle` throws `TypeError`.

Counts: pair rows 30, per-task rows 12, findings 20 (material: F1-F14, minor: F15-F20).
