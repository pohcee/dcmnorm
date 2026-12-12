### Task 4: Make the codec path fast enough (opt-level, JPEG-LS hot loops)

Measured while planning: Node 22, this laptop, one 8 MP 12-bit tomo frame, wasm built as vendored (`opt-level = "s"`,
then `wasm-opt -Os`):

| Codec | `exportFrameTexture` (no gzip) | Same, with gzip (the viewer's default today) | `transcode` → ELE (≈ codec only) | Same, whole crate at `opt-level = 3`, no wasm-opt |
|---|---|---|---|---|
| HTJ2K | 359 ms | 960 ms | 385 ms | 206 ms |
| JPEG-LS | 412 ms | 1,076 ms | 435 ms | 275 ms |
| J2K | 1,103 ms | 1,739 ms | 1,124 ms | 963 ms |

So the codecs dominate. Gzip adds about 600 ms per frame, and Task 7 removes it. `FrameDecoder` alone cannot reach
≤ 120 ms; the optimisation level is the cheapest large lever.

**Files:**
- Create: `viewer/bench/frame-node.mjs`.
  - Usage: `node bench/frame-node.mjs <wasm dir> <file.dcm>...`, or
    `node bench/frame-node.mjs --dump <out dir> <wasm dir> <file.dcm>...`.
  - `--dump` writes each file's frame-0 codestream (`codestreamOf` of its span) to `<out dir>/<basename>.f0.bin` and
    times nothing.
  - It times `indexFrames` and then `FrameDecoder.decodeInto` (mean, p50, p95 over 5 frames, after 1 warm-up) in Node.
  - It prints one JSON line per file: `{file, ts, indexMs, decodeMs: {mean, p50, p95}, wasmBytes, wasmGzipBytes}`.
- Modify: `viewer/bench/make_tomo.py`: also write `tomo_htj2k.dcm` (`1.2.840.10008.1.2.4.201`).
  - The gate and dataset names used from here on are `tomo_raw.dcm`, `tomo_htj2k.dcm`, `tomo_jls.dcm`, `tomo_j2k.dcm`
    and `tomo_rle.dcm`.
  - The 2026-12-11 results named them `native.dcm` and `tomo_<ts-uid>.dcm`; Task 10's `gates.mjs` maps those.
- Modify: `Cargo.toml`, adding per-package overrides under `[profile.wasm-release.package.<name>]` (opt-level 3) for the
  set that wins (see Step 3). `bindings/wasm/build.sh`: the wasm-opt level, if Step 3 says so.
- Modify: `crates/dcmnorm-jpegls/src/decode.rs`, for hot-loop changes found by profiling (Step 4).
- Test: the existing `cargo test -p dcmnorm-jpegls` suite plus Task 2/3 equivalence tests (bit-exact).

**Interfaces:**
- Consumes: the Task 3 exports.
- Produces: `frame-node.mjs`'s JSON line format (Task 12 reads it into the results file).

- [ ] **Step 0: wasm-opt.**
  - Install binaryen's `wasm-opt` from the npm `binaryen` package into a scratch dir:
    `npm install --prefix <scratch> binaryen@123`, matching release.yml's `BINARYEN_VER="123"`. Use the nearest
    published 123.x. It is not a repo dependency.
  - Put `<scratch>/node_modules/.bin` on PATH for this task only, so `build.sh` runs wasm-opt as release CI does.
  - The baseline and every variant are built the same way (all with wasm-opt), so the 115% size rule compares like with
    like.
- [ ] **Step 1:** Run `frame-node.mjs` with today's build (rebuilt with `build.sh` and that wasm-opt) on `$BENCH_DATA/tomo/tomo_*.dcm` (`python3 bench/make_tomo.py`
  makes them). Save the baseline as `viewer/bench/results/<date>-phase3-codec.json` under `"baseline"`.
- [ ] **Step 2:** Build these variants into scratch dirs (`CARGO_TARGET_DIR`, `wasm-bindgen --out-dir`, not `pkg/`):
  - (a) codec crates only at opt-level 3 (`j2k`, `j2k-native`, `j2k-core`, `j2k-codec-math`, `j2k-types`,
    `j2k-profile`, `dcmnorm-jpeg2000`, `dcmnorm-jpegls`, `dcmnorm-jpeg`, `dcmnorm-transcode`);
  - (b) (a) plus `dcmnorm`;
  - (c) everything at opt-level 3.

  Run each with `wasm-opt -Os` and with `wasm-opt -O3`. Record every variant's decode means and gzip size in the same
  JSON.
- [ ] **Step 3: Pick by rule.** Take the variant with the lowest HTJ2K + JPEG-LS mean whose gzipped `.wasm` is ≤ 115%
  of the baseline's.
  - Only if that variant beats the baseline: put its overrides in `Cargo.toml` and, if its wasm-opt level differs,
    change `build.sh` (and nothing in CI unless the level differs), with a comment citing the JSON.
  - If none fits within 115%, or none beats the baseline, change neither file and record why in the JSON.
- [ ] **Step 4: JPEG-LS profile.**
  - Add an `#[ignore]` test `jpegls_decode_timing` in `crates/dcmnorm-jpegls/tests/`. It decodes the frame at
    `$JPEGLS_BENCH_FRAME` (a raw codestream file; write one from the tomo JPEG-LS frame 0 with `frame-node.mjs --dump`)
    10 times.
  - Profile it with `perf record -g cargo test --release -p dcmnorm-jpegls -- --ignored jpegls_decode_timing`.
  - Change only functions over 10% of samples.
  - Each change must keep `cargo test -p dcmnorm-jpegls` and the Task 2/3 equivalence tests passing (output
    bit-identical).
  - Stop when the wasm JPEG-LS mean is ≤ 120 ms, or when no function is over 10%. List the top 5 functions before and
    after in the commit message.
- [ ] **Step 5:** `cargo test -p dcmnorm-jpegls -p dcmnorm frame_`, `bindings/wasm/build.sh`, `npm run sync-wasm`,
  `npm test`, then `frame-node.mjs` again, saving `"chosen"` in the JSON. Expected: tests PASS, and HTJ2K and JPEG-LS
  means are below the baseline.
- [ ] **Step 6: Commit** `perf(wasm): codec crates at opt-level 3; JPEG-LS decode hot loops` (with the results JSON).

