# Viewer benchmark harness

Measures the browser-side pipeline the dcmnorm Viewer depends on: indexing large DICOM files,
reading frame bytes, decoding, and uploading to the GPU. The page (`index.html`, `main.js`) drives a
pool of workers (`worker.js`) that use the vendored dcmnorm-wasm build. Playwright (headless
Chromium with GPU flags `--use-angle=gl --enable-gpu --ignore-gpu-blocklist`) runs it.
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
node bench/run.mjs out.json path/to/a.dcm path/to/b.dcm ...   # full run
node bench/run.mjs --smoke                                    # quick sanity check
node bench/followup.mjs out.json path/to/slide.dcm ...        # follow-up experiments
```

Single-frame decode in Node (`indexFrames`, then `FrameDecoder.decodeInto` on frames 1-5 after a
warm-up), one JSON line per file; `--dump` writes each file's frame-0 codestream instead:

```sh
node bench/frame-node.mjs app/vendor/dcmnorm-wasm $BENCH_DATA/tomo/tomo_*.dcm
node bench/frame-node.mjs --dump out/ app/vendor/dcmnorm-wasm $BENCH_DATA/tomo/tomo_jls.dcm
```

`results/2026-12-12-phase3-codec.json` records the wasm optimisation-level comparison made with it.

`--smoke` uses only `test/files/wsi.dcm` and `test/files/ct.dcm`, skips cache eviction and OPFS, and
exits non-zero unless every stage returns finite numbers. It writes `$BENCH_OUT/smoke.json`.

## Stages (per file, in `run.mjs`)

| Stage | Measures |
|---|---|
| `indexCold` | Scanning the file to find the pixel data and fragment offsets, from a cold cache |
| `read_frs_*`, `read_async_*` | Random frame reads via synchronous `FileReaderSync` vs async `Blob.slice`, cold and warm; `_c16` is 16-way concurrency |
| `opfsCopy`, `read_opfs_*` | Copying the file into the Origin Private File System and reading frames from it with sync access handles |
| `decode_*` | Single-worker decode of frames already in memory: `bitmap` (createImageBitmap), `imagedecoder` (WebCodecs), `wasm-rgb` / `wasm-gray` (dcmnorm-wasm), or `raw` |
| `pipe_<read>_<decode>_{cold,warm}` | End to end through the worker pool into a WebGL2 texture: time to first frame, time for all, decode mean, upload call time |
| `volume` | CT-like volume upload: R16UI staging to an R16F 3D texture on the GPU vs a CPU half-float LUT |

`followup.mjs` additionally compares chunked-scan window sizes (64 KiB, 1 MiB, 4 MiB) and the
JPEG decode variants (`*-copy` forces a copy into an RGBA buffer).

## Cold-cache eviction

"Cold" means the OS page cache holds none of the file. Before each cold stage `lib.mjs` calls
`posix_fadvise(POSIX_FADV_DONTNEED)` on the input (and on the browser profile's OPFS files, found
under `$BENCH_OUT/profile/Default/File System`) through `python3 -I`. This needs no root, but only
drops clean pages, so the numbers are meaningful for local disks on Linux. Warm runs repeat a stage
immediately without eviction.
