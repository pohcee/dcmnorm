# Viewer benchmark harness

Measures the browser-side pipeline the dcmnorm Viewer depends on: indexing large DICOM files,
reading frame bytes, decoding, and uploading to the GPU. The page (`index.html`, `main.js`) drives a
pool of workers (`worker.js`) that use the vendored dcmnorm-wasm build, and the viewer's own
`WasmStudySource` (the real viewer path). Playwright (headless Chromium with GPU flags
`--use-angle=gl --enable-gpu --ignore-gpu-blocklist`) runs it. `lib.mjs` serves `viewer/` as the
root, on 127.0.0.1 only: the page is `/bench/index.html`, the wasm `/app/vendor/dcmnorm-wasm/`, and the page and
workers import the viewer's modules from `/src/`.
Recorded results are in `results/` (`2026-12-11-full.json`, `2026-12-11-followup.json`).

## Setup

```sh
bindings/wasm/build.sh                 # repo root
cd viewer && npm ci && npm run sync-wasm
npx playwright install chromium        # once
```

Environment: `BENCH_DATA` (inputs, default `bench/data`), `BENCH_OUT` (browser profile, logs, smoke
output, default `bench/out`; both gitignored). Optional `BENCH_LOG` overrides the log path.

Data: `bench/fetch-slides.sh` downloads three OpenSlide whole-slide images (3DHISTECH-1, 3DHISTECH-2,
CMU-1-JP2K-RCT-v2; several GB, sha256-verified) into `$BENCH_DATA/slides/<name>/`.
`python3 bench/make_tomo.py` writes a synthetic 60-frame tomosynthesis series into `$BENCH_DATA/tomo/`
and transcodes it with `dcmnorm --transfer-syntax` (RLE with pydicom; needs numpy, pydicom, `dcmnorm` on PATH).

## Running

```sh
node bench/run.mjs out.json $BENCH_DATA/slides/3DHISTECH-2 $BENCH_DATA/tomo/tomo_htj2k.dcm ...   # full run
node bench/run.mjs --smoke                                    # quick sanity check
node bench/gates.mjs out.json [--baseline bench/results/2026-12-11-full.json]   # gates (below)
node bench/followup.mjs out.json path/to/slide.dcm ...        # follow-up experiments
```

A directory argument benches the largest file in it (archives skipped) and names the dataset after
the directory (`3DHISTECH-2`); a file argument is named by its basename (`tomo_htj2k.dcm`). Each
dataset's result records `{dataset, file, bytes}` beside its stages.

Single-frame decode in Node (`indexFrames`, then `FrameDecoder.decodeInto` on frames 1-5, or 1-n
with `--frames n`, after a warm-up), one JSON line per file with `outSha256`, the hash of the
decoded frames (to compare two bundles byte for byte); `--dump` writes each file's frame-0
codestream instead:

```sh
node bench/frame-node.mjs app/vendor/dcmnorm-wasm $BENCH_DATA/tomo/tomo_*.dcm
node bench/frame-node.mjs --frames 100 ../bindings/wasm/pkg-simd $BENCH_DATA/slides/CMU-1-JP2K-RCT-v2/<largest>.dcm
node bench/frame-node.mjs --dump out/ app/vendor/dcmnorm-wasm $BENCH_DATA/tomo/tomo_jls.dcm
```

`results/2026-12-12-phase3-codec.json` records the wasm optimisation-level comparison made with it.

simd128 bundle (`bindings/wasm/build.sh --simd`, spec section 7.6): not shipped: HTJ2K 78.7 -> 56.0 ms
(-28.9%), JPEG-LS 122.9 -> 120.8 ms (-1.7%, the rule needs -20% on both), outputs byte-identical, gzipped
.wasm +0.5% (claude-dev, `results/2026-12-13-phase3-simd.json`).

`--smoke` uses only `test/files/wsi.dcm` and `test/files/ct.dcm`, skips cache eviction, OPFS and the
warm pipelines, and exits non-zero unless every stage returns finite numbers and each dataset has
`indexCold`, `indexFrames_4m_cold`, `decode_framedecoder`, `pipe_frs_framedecoder_cold` and
`source_cold`. It writes `$BENCH_OUT/smoke.json`; CI runs only this.

## Stages (per file, in `run.mjs`)

| Stage | Measures |
|---|---|
| `indexCold` | Scanning the file to find the pixel data and fragment offsets, from a cold cache |
| `read_frs_*`, `read_async_*` | Random frame reads via synchronous `FileReaderSync` vs async `Blob.slice`, cold and warm; `_c16` is 16-way concurrency |
| `opfsCopy`, `read_opfs_*` | Copying the file into the Origin Private File System and reading frames from it with sync access handles |
| `decode_*` | Single-worker decode of frames already in memory: `bitmap` (createImageBitmap), `imagedecoder` (WebCodecs), `wasm-rgb` / `wasm-gray` (dcmnorm-wasm), or `raw` |
| `pipe_<read>_<decode>_{cold,warm}` | End to end through the worker pool into a WebGL2 texture: time to first frame, time for all, decode mean, upload call time |
| `indexFrames_{64k,1m,4m}_cold` | `wasm.indexFrames` over a counting source with 64 KiB / 1 MiB / 4 MiB windows, cold: `{ms, reads, fragments, method, frames}` (and the `FrameDecoder` the frames take) |
| `decode_framedecoder` | `FrameDecoder.decodeInto` over spans already in memory, one worker: `{n, mean, p50, p95}` |
| `decode_framedecoder_copy` | JPEG baseline only: the span's codestream through `ImageDecoder` + `copyTo` RGBA (the viewer worker's browser route) |
| `pipe_frs_framedecoder_{cold,warm}` | As `pipe_*`: the pool reads each span (`FileReaderSync`), `FrameDecoder` decodes it, `texSubImage3D` uploads it |
| `source_{cold,warm}` | The real viewer path: `createWasmSource({provider})` over the one file. `readyMs` (workers, header pass, frame index), `firstMs` (`studies.imageTexture` of frame 0; a WSI: its centre tile), `allMs` (`studies.imageStackTexture` of every frame; a WSI: 60 centre tiles at once), `routes` (the stage's `stats.routes` delta), `decodes`, `wholeReads`, `frameIndex`. Cold: page cache evicted and an empty in-memory frame-index cache; warm: that cache (the index comes from it), file cached. A JPEG-baseline colour WSI is `COLOR_PASSTHROUGH_ELIGIBLE` for `imageTexture`, so its tiles go through the source's frame op as WSI tile requests (`icc: "ignore"`), `via: "frame"` (decided before timing). A WSI's centre tile (`firstMs`) is also one of the `allMs` tiles, and is decoded again there |
| `volume` | CT-like volume upload: R16UI staging to an R16F 3D texture on the GPU vs a CPU half-float LUT. `volume.wasm`: `packStoredLayers` (`contentKind: "volume"`) and `finishVolume` (`targetMaxDim` 256) over a synthetic 512x512x400 stored-u16 volume whose rescale differs slice to slice |

`followup.mjs` additionally compares chunked-scan window sizes (64 KiB, 1 MiB, 4 MiB) and the
JPEG decode variants (`*-copy` forces a copy into an RGBA buffer).

The source stages read the `WasmStudySource` counters (`src/core/decode/wasm-source.js`):

- `stats.routes`: the `frame` jobs by the route that decoded them (`imagedecoder`, `bitmap`, `wasm`,
  `legacy`), one per job (a job shared by several requests counts once).
- `stats.decodes`: every worker job the source started: the frame jobs and also its `render`,
  `volumePlan`, `stackPack` and `volumeFinish` jobs. It is not the sum of `stats.routes`.
- `stats.wholeReads`: the files those jobs read whole. Whole reads in the open-time header pass are
  not counted here (that pass is in `stats.frameIndex`, `{cached, scanned}`).
- A frame result's `readMs` is the time in the file's reads, `decodeMs` the rest. On the no-span
  path (no frame index) the export's reads are timed one by one; on the legacy route the header
  read for the 1-frame object is in `readMs`.

## Gates

`gates.mjs` checks a results file against the spec's section 13 gates. It prints one line per gate:
`PASS`, `FAIL` or `MISSING`, the measured value, the gate, and the section 3 value (a constant in
`gates.mjs`). It exits 1 on any `FAIL`. `MISSING` means the run did not have the dataset, and is not
a failure. A dataset the run has fails a gate whose measure it lacks: the dataset threw (run.mjs
records its `error`), or the stage errored, was skipped (`{skipped, reason}`: indexFrames failed
or `FrameDecoder` refused the frames) or is absent. R1 is recorded only: `REC`, or `ERR` when it
could not be measured, which does not change the exit code. The datasets
are run.mjs's names: the slide directories from `fetch-slides.sh` and the tomo basenames from
`make_tomo.py`. `--baseline` adds the 2026-12-11 measured values of the tomo datasets, through a
fixed alias map (`tomo_raw.dcm` is `native.dcm`, `tomo_htj2k.dcm` is
`tomo_1.2.840.10008.1.2.4.201.dcm`, `tomo_jls.dcm` is `...4.80.dcm`, `tomo_j2k.dcm` is
`...4.90.dcm`); that run's slide keys are level basenames that are not unique, so slides are not
mapped. `node bench/gates.mjs --self-test` checks the gate logic on a hand-written results object.

| Id | Dataset | Measure | Gate | Section 3 |
|---|---|---|---|---|
| G1 | `tomo_htj2k.dcm` | `decode_framedecoder.mean` | <= 120 ms | 333 ms |
| G2 | `tomo_jls.dcm` | `decode_framedecoder.mean` | <= 120 ms | 358 ms |
| G3 | `3DHISTECH-2` | `indexFrames_4m_cold.ms` | <= 1,000 ms | 750 ms |
| G4 | `3DHISTECH-2` | `pipe_frs_imagedecoder_cold` first / all | <= 25 / <= 75 ms | 17 / ~60 ms |
| G5 | `3DHISTECH-1` | `pipe_frs_imagedecoder_cold` all | <= 180 ms | ~145 ms |
| G6 | `tomo_htj2k.dcm` | `source_cold` first / all | <= the same dataset's `decode_framedecoder.mean` + 50 ms / <= 2,000 ms | 0.6 s / 5.5 s |
| G7 | `tomo_raw.dcm` | `source_cold` first / all | <= 100 / <= 600 ms | 65 / 300 ms |
| G8 | `CMU-1-JP2K-RCT-v2` | `decode_framedecoder.mean` | <= 9 ms | 9 ms |
| R1 | `tomo_j2k.dcm` | `decode_framedecoder.mean`, `source_cold` | recorded, no gate | 1,107 ms / 15 s |

The gates hold on the reference laptop; elsewhere the numbers are informative only.

## Cold-cache eviction

"Cold" means the OS page cache holds none of the file. Before each cold stage `lib.mjs` calls
`posix_fadvise(POSIX_FADV_DONTNEED)` on the input (and on the browser profile's OPFS files, found
under `$BENCH_OUT/profile/Default/File System`) through `python3 -I`. This needs no root, but only
drops clean pages, so the numbers are meaningful for local disks on Linux. Warm runs repeat a stage
immediately without eviction.
