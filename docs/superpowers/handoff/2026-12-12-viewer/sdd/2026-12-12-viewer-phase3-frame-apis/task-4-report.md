# Task 4 report: make the codec path fast enough

**Status: DONE_WITH_CONCERNS.** HTJ2K meets the 120 ms gate in Chromium (about 114 ms). In Node it is just over (124-127 ms). JPEG-LS misses: about 190-200 ms. That miss is recorded and, per the ledger ruling, does not block the phase.

## Commits
- `8eb5f81` fix(dicom_io,wasm): Task 2/3 review follow-ups for FrameDecoder and the frame exports
- `d0547fc` perf(wasm): codec crates at opt-level 3; JPEG-LS decode hot loops. This commit includes `viewer/bench/results/2026-12-12-phase3-codec.json`.

## Before / after (8.18 MP 12-bit tomo frame, `decodeInto` only, ms)
Node 22: medians of 10 interleaved repeats for HTJ2K and JPEG-LS (each repeat is the mean of 5 frames after a warm-up). The other codecs come from one full run each (p50 of 5 frames). Chromium: headless Playwright chromium-1248, three runs, p50 of 5 frames per run.

| Codec | Node before | Node after | Chromium before | Chromium after |
|---|---|---|---|---|
| HTJ2K | 179.1 | 127.2 | 174-186 | 110-114 |
| JPEG-LS | 212.6 | 199.9 | 205-249 | 188-194 |
| J2K | 958 | 919 | 972-992 | 915-939 |
| RLE | 61 | 35 | 55-57 | 34-36 |
| native | 13 | 6 | 13-15 | 6 |

The gzipped `.wasm` (gzip -9, Python) grew from 2,352,711 to 2,566,645 bytes (109.1%). Uncompressed it grew from 6,540,194 to about 6.8 MB.

Note: this baseline is lower than the planner's 359/412 ms. Those numbers timed `exportFrameTexture`/`transcode`, which include whole-object copies. These time `FrameDecoder.decodeInto` alone.

## Variant pick (Step 2/3)
Every variant was built with binaryen 123.0.0 from npm, installed in scratch, and run with build.sh's flags. All of them are within 115% of the baseline's gzipped size.

Ranking by median HTJ2K + JPEG-LS: b-O3 346, b-Os 353, c-O3 354, c-Os 358, a-O3 359, a-Os 375, base-O3 427, baseline 392-405.

- **Picked:** b-O3, which is the codec crates plus `dcmnorm` at opt-level 3, with wasm-opt -O3.
- **Overrides:** they are in `Cargo.toml` as `[profile.wasm-release.package.*]`.
- **build.sh:** it now runs `-O3`. CI only calls build.sh, so nothing in CI changed.
- **Caveat:** b-O3, b-Os and c-O3 are within about 1% of each other, which is smaller than the run-to-run noise. The rule picked the lowest number.
- **Finding:** the opt-level barely moves JPEG-LS (about 215 ms in every variant). Only HTJ2K, RLE and native gain from it.

## JPEG-LS (Step 4)
- `perf record` is unavailable here because `kernel.perf_event_paranoid = 4` and I did not change sysctl. I profiled the wasm with `node --cpu-prof` instead, on a wasm-bindgen build without wasm-opt so the function names survive.
- `decode_scan_t87_with` takes about 75% of all samples (about 90% of the decode) because every per-pixel step is inlined into it.
- **Change:** `BitReader::read_regular_error` no longer uses the 8-bit Golomb LUT. Most codes here are longer than 8 bits, so the LUT hit/miss branch mispredicts.
  - Output is bit-identical: the decode checksum is unchanged, and the jpegls tests and frame-decoder equivalence tests pass.
  - wasm: 212 → 200 ms.
  - Native minimum time: tomo unchanged at about 165 ms; dx 75 → 65 ms; ct 4 → 3 ms.
- **Stopped:** the only function over 10% is the whole inlined scan loop, so it cannot be split further. Getting to 120 ms needs about 1.7x on a sequential Golomb decode that already runs at about 21 ns/pixel natively. That is restructuring, not a hot-loop tweak.
- The top 5 functions before and after are in the commit message and the JSON.

## Carried items
**Task 2 follow-ups:**
- The RGB test now iterates every colour fixture. It checked 16: explicit_vr_be, rgb_interleaved, rgb_planar, sc_jpeg_baseline, sc_jpeg_dcmtk_cr, five dcmtk_ybr, sc_jpeg_lossless (.70, asserted), sc_odd_length(+_jpeg), us, wsi, wsi_ybr.
- It also checks HTJ2K, J2K and JPEG-LS transcodes of rgb_interleaved. JPEG lossless .70 has no encoder in this build, so the fixture covers it.
- New YBR sources: native planar YBR_FULL, plus no-MCT YBR_FULL labelled HTJ2K and J2K.
  - The build's J2K encoders always apply the MCT, so the no-MCT codestream comes from `openjph-core` (an existing dev-dependency).
  - The test asserts `uses_mct == Some(false)`.
- Further cases added:
  - HTJ2K 8-bit grey.
  - The HTJ2K LayoutMismatch fallback (mr.dcm with Columns halved): the registry decode matches the legacy path.
  - Native signed 8-bit.
  - `mismatched == ["dx2.dcm"]`, and dx2 renders through `single_frame_part10` identically to the whole file.
  - `single_frame_part10` with a 2-item span. The legacy path cannot render the split file, so this compares against sc_jpeg_baseline.
  - `single_frame_part10` with a big-endian native span.
  - BE transcodes are asserted to be Explicit VR Big Endian: the TS UID plus the `7FE0 0010 'OW'` header bytes.
- YBR_FULL_422 from RLE or J2K/HTJ2K is now turned down up front in `frame_decoder_support`. RED: `unsupported_reasons` panicked before the change.

**Task 3 follow-ups:**
- `window` now accepts up to 16777216. RED: the new wasm-frames assertion failed on the old wasm; GREEN after the rebuild.
- Added a comment on the u64→f64 invariant.
- Added the `decodeInto` doc for the int16 view and the even `byteOffset`.

## Other changes
- `viewer/bench/frame-node.mjs` (new): JSON lines as specified, plus `--dump`.
- Ignored test `crates/dcmnorm-jpegls/tests/decode_timing.rs` (new).
- `make_tomo.py` now writes `tomo_htj2k.dcm`. It also writes RLE through pydicom: its old `dcmnorm --transfer-syntax 1.2.840.10008.1.2.5` call fails because dcmnorm has no RLE encoder.
- bench README updated.

## Tests
- `cargo test -p dcmnorm-jpegls -p dcmnorm frame_`: 107 passed, plus every jpegls suite.
- `cargo test -p dcmnorm jpeg_ls|jpegls`: passed.
- fmt check and the CI clippy command (`-D warnings`): clean.
- `npm test`: 87/87.
- `npm run test:ui`: 15/15.

## Concerns
- JPEG-LS misses the gate at about 190-200 ms, and HTJ2K is at 124-127 ms in Node (Chromium passes).
- The variant ranking is within noise. The machine was shared during the runs, with load averages of 4-20.
- `codestreamOf` did not exist as an export, so `frame-node.mjs` defines it: it strips item headers and concatenates the fragments.
- The scratch data names (tomo_raw etc.) are symlinks to the 2026-12-11 files in $SCRATCH/benchdata/tomo.


## Fix round 1

### 1. Does the JPEG-LS LUT removal regress 8-bit content?
It did, slightly, so I kept the LUT for 8-bit samples. `read_regular_error` now uses the LUT only when `qbpp <= 8` (samples of at most 8 bits); wider samples skip it, as in d0547fc.

**Method:** native release `decode_timing` binaries for three decoders: `before` (the 163e1a4 decoder), `nolut` (d0547fc) and `hybrid` (this round). Each binary ran 15 interleaved rounds, alternating the order. Each round's value is the median of 10 decodes, and the table gives the median of the 15 rounds, in ms. Load average over the run went from 7 to 3.6.

| frame 0 of | before | nolut | hybrid |
|---|---|---|---|
| sc | 13.952 | 14.418 (+3.3%) | 13.773 (-1.3%) |
| us2 | 0.576 | 0.595 (+3.3%) | 0.587 (+1.9%) |
| us | 2.986 | 3.123 (+4.6%) | 2.981 (-0.2%) |
| wsi | 0.978 | 0.776 (-20.7%) | 1.060 (+8.4%) |
| dx | 75.768 | 68.321 (-9.8%) | 68.786 (-9.2%) |
| tomo_jls | 163.102 | 167.139 (+2.5%) | 169.526 (+3.9%) |

- `sc` is 1 MP 8-bit grey, `us` is 8-bit RGB, `us2` and `wsi` are small 8-bit images, and `dx` and `tomo_jls` are 12-bit.
- An earlier 15-round session, run without the hybrid, measured nolut at sc +2.1% and us -1.1%.
- `us2` and `wsi` decode in under 1 ms, so their differences are noise.
- Removing the LUT costs 8-bit images about 3-5%. The hybrid keeps 8-bit at its old speed and keeps the dx gain (-9%).
- Decode checksums are identical for all three decoders on tomo and sc.

**Docs updated:**
- `crates/dcmnorm-jpegls/README.md`:
  - the LUT bullet no longer has the "~85–95%" claim and now says the LUT is used for at most 8 bits;
  - `REGULAR_GOLOMB_LUT` is marked "used for samples of at most 8 bits";
  - the benchmark table is noted as measured before the change and not re-measured, because the charls comparison harness isn't in this repo.
- The `read_regular_error` doc comment now states only what was measured.

### 2–4. Chromium ≥5 runs, load, gzip measure
These runs used the rebuilt wasm (`build.sh` with the hybrid change).

**Method:**
- Node: 10 interleaved repeats; each value is the median of the per-repeat means of 5 frames. J2K, RLE and native come from one full run (p50 of 5 frames).
- Chromium: 5 runs; each value is the median of the per-run p50s.
- Load averages are recorded in the JSON (`fixRound1.load`):
- node-repeats start  15:27:43 up 23:53,  1 user,  load average: 16.66, 8.42, 9.12
- node-repeats end  15:29:00 up 23:54,  1 user,  load average: 14.45, 10.63, 9.90
- node-full start  15:29:00 up 23:54,  1 user,  load average: 14.45, 10.63, 9.90
- node-full end  15:29:18 up 23:54,  1 user,  load average: 11.92, 10.26, 9.79
- chromium start  15:29:18 up 23:54,  1 user,  load average: 11.92, 10.26, 9.79
- chromium end  15:32:12 up 23:57,  1 user,  load average: 15.66, 11.36, 10.16
- 8-bit JPEG-LS native comparison: 15:22:10 up 23:47,  1 user,  load average: 7.03, 9.27, 10.14 / 15:24:10 up 23:49,  1 user,  load average: 3.65, 7.23, 9.29

| Codec | Node before | Node after | Chromium before | Chromium after |
|---|---|---|---|---|
| HTJ2K | 186.6 | 134.6 | 186.8 | 116.5 |
| JPEG-LS | 217.5 | 203.8 | 206.9 | 194.4 |
| J2K | 979.9 | 926.9 | 1020.7 | 974.6 |
| RLE | 61.5 | 36.4 | 62.8 | 35.6 |
| native | 13.3 | 6 | 13 | 6.4 |

**HTJ2K in Chromium:** median 116.5 ms over 5 runs (108-128 ms), so the gate is met at the median. Node is over: 134.6 ms at load 12-17, and 120-127 ms in quieter earlier runs.

**JPEG-LS:** about 194 ms in Chromium and 204 ms in Node, so it misses the gate.

**Size:**
- Gzipped size: 2567281 bytes, 109.1% of the baseline (Python gzip level 9).
- The size rule uses Python gzip level 9. That is now stated in the JSON's `sizeRule` field.
- `frame-node.mjs` reports Node zlib level 9 instead (2,583,913 vs 2,368,306 bytes, 109.1%); the two ratios agree.
- The `machine` field now records the load.

### 5. YBR_FULL_422-labelled J2K/HTJ2K that uses the MCT
- **Comment:** the `frame_decoder_support` comment now says these files take the legacy route.
- **Cost:** they only lose the fast path; the output is still correct.
- **Scope:** rejecting them up front covers every YBR_FULL_422 J2K/HTJ2K file, whether or not it uses the MCT.

### Commands and output
```
$ cargo fmt --all --check
fmt ok
$ cargo test -p dcmnorm-jpegls
     Running unittests src/lib.rs (target/debug/build/dcmnorm-jpegls/d8580031bdfd1c56/out/dcmnorm_jpegls-d8580031bdfd1c56)
test result: ok. 57 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
     Running tests/charls_conformance.rs (target/debug/build/dcmnorm-jpegls/e8532d98b88c97ba/out/charls_conformance-e8532d98b88c97ba)
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
     Running tests/decode_timing.rs (target/debug/build/dcmnorm-jpegls/01d012402dafe3bd/out/decode_timing-01d012402dafe3bd)
test result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s
     Running tests/fuzz_crash_regressions.rs (target/debug/build/dcmnorm-jpegls/d07fa8b6aee1ad3b/out/fuzz_crash_regressions-d07fa8b6aee1ad3b)
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
     Running tests/fuzz_regressions.rs (target/debug/build/dcmnorm-jpegls/b63e6134fbb61eb7/out/fuzz_regressions-b63e6134fbb61eb7)
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
     Running tests/mutation.rs (target/debug/build/dcmnorm-jpegls/be0bc583762bd17c/out/mutation-be0bc583762bd17c)
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
     Running tests/t87_roundtrip.rs (target/debug/build/dcmnorm-jpegls/5779d4629931b003/out/t87_roundtrip-5779d4629931b003)
test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
$ cargo test -p dcmnorm-jpegls -p dcmnorm frame_
test result: ok. 107 passed; 0 failed; 0 ignored; 0 measured; 417 filtered out; finished in 19.12s
$ cargo test -p dcmnorm jpeg_ls
test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 515 filtered out; finished in 0.10s
$ cargo clippy --release --locked --workspace --all-targets --exclude dcmnorm-node --exclude dcmnorm-python --exclude dcmnorm-java -- -D warnings
    Finished `release` profile [optimized] target(s) in 4.76s
$ npm test
# tests 87
# pass 87
# fail 0
$ npm run test:ui
  15 passed (13.8s)
```
