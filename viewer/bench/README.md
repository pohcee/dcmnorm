# Viewer benchmark harness

Measures the browser-side pipeline the dcmnorm Viewer depends on: indexing large DICOM files,
reading frame bytes, decoding, and uploading to the GPU. The page (`index.html`, `main.js`) drives a
pool of workers (`worker.js`) that use the vendored dcmnorm-wasm build, and the viewer's own
`WasmStudySource` (the real viewer path). Playwright (headless Chromium with GPU flags
`--use-angle=gl --enable-gpu --ignore-gpu-blocklist`) runs it. `lib.mjs` serves `viewer/` as the
root, on 127.0.0.1 only: the page is `/bench/index.html`, the wasm `/app/vendor/dcmnorm-wasm/`, and the page and
workers import the viewer's modules from `/src/`.
Recorded results are in `results/` (`2026-12-11-full.json`, `2026-12-11-followup.json`; phase 3:
`2026-12-13-phase3.json` and its gates, and the tomo re-run after the final-review fixes,
`2026-12-13-phase3-final-fixes.json` and its gates, [below](#phase-3-results)).

## Setup

```sh
bindings/wasm/build.sh                 # repo root
cd viewer && npm ci && npm run sync-wasm
npx playwright install chromium        # once
```

Environment: `BENCH_DATA` (inputs, default `bench/data`), `BENCH_OUT` (browser profile, logs, smoke
output, default `bench/out`; both gitignored). Optional `BENCH_LOG` overrides the log path. `BENCH_MACHINE` labels the
machine in the results' `machine` (beside the CPU model, cores, memory, platform and Node version, read by `run.mjs`).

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
dataset's result records `{dataset, file, bytes}` beside its stages; `file` is the input's path relative to
`BENCH_DATA` (`tomo/tomo_htj2k.dcm`), else its basename, never an absolute path (`--smoke` checks it).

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
.wasm +0.5% (the 12-core test machine below, `results/2026-12-13-phase3-simd.json`).

`--smoke` uses only `test/files/wsi.dcm` and `test/files/ct.dcm`, skips cache eviction, OPFS and the
warm pipelines, and exits non-zero unless every stage returns finite numbers and each dataset has
`indexCold`, `indexFrames_4m_cold`, `decode_framedecoder`, `pipe_frs_framedecoder_cold` and
`source_cold`. It then opens a synthetic 100000 x 100000 slide (below) in the viewer page and checks the
visible-tiles-only rule. It writes `$BENCH_OUT/smoke.json`; CI runs only this.

### The huge-slide smoke

`make_slide.mjs` writes a synthetic whole slide image the size of a large real one:

```sh
node bench/make_slide.mjs OUT_DIR [--size 100000] [--tile 256]
```

- `slide_l0.dcm` is `size` x `size`, JPEG baseline, TILED_FULL (152,881 frames at the defaults), with an Extended
  Offset Table (and so an empty Basic Offset Table); `slide_l1.dcm` to `slide_l4.dcm` are downsamples of 4, 16, 64 and 256.
- A frame is one of four real JPEG tiles (about 2 KB each), repeated, so the base level is about 350 MB (all five files
  about 370 MB) instead of tens of GB. Every UID is synthetic (under 2.25). The headers come from the vendored wasm's
  `datasetWrite`; the pixel data is streamed to disk, never held as one buffer.

`--smoke` writes it once, to `$BENCH_OUT/slide` when `BENCH_OUT` is set and else to `dcmnorm-bench-slide` in the OS
temp directory, and reuses it while its `.complete` marker matches (the size and tile options, the file names and a
hash of `make_slide.mjs`; otherwise it is written again). It is never written inside the repository and never committed:
delete the directory when you are done. The smoke then opens the five files in the viewer page (`app/index.html`, the
real slide viewport), waits for the tiles, zooms to the base level at the centre (`zoomTo("1:1")`), waits again, and
records in `smoke.json`'s `slide`:

| Key | Meaning |
|---|---|
| `slideOpenMs` | From choosing the files until the viewer shows the slide |
| `slideTileRequests` | The `studies.wsiTile` requests the source saw. The smoke fails unless it is 1 to 199 |
| `slideLevelAtEnd` | The level in use after zooming to the base level. The smoke fails unless it is 0 |
| `slideBaseTiles` | The base level's tiles decoded and uploaded after zooming to it. The smoke fails unless it is at least 1 |
| `slideTileErrors` | The tiles that could not be shown. The smoke fails unless it is 0 |
| `slideHeapMb` | The page's used JS heap at the end (reported, not gated) |

Under a memory cap (`systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 npm run bench -- --smoke`) the
run's cgroup peak was about 1.5 GB, counting the page cache of the 370 MB the browser read.

## Video

```sh
node bench/video.mjs clip.dcm ... [--seconds 10] [--cores 4]
taskset -c 0-3 node bench/video.mjs clip.dcm --cores 4    # as on a computer with 4 cores
```

Opens each file in the viewer itself and plays it from the first frame, with nothing decoded yet: at its own rate, then at
120 fps. One JSON line per file: the frames shown per second, dropped (none since playing stalls instead of dropping) and the
stalls (how many, and how long in all), the longest time without a new picture, the decode
workers alive (`workers`) and how many of them were busy on average (`workersBusy`), the decoding time per frame and the JS
heap. Videos to play are made locally; none is in the repository beyond the small test clips.

A 12-core test machine (Ryzen 9 9950X, no GPU: WebGL in software; 2026-12-15, MPEG-2 at 30 fps, about 10 Mbit/s at 1024x768).
The machine was shared, with a load of 12 to 35, hence the ranges:

| | Shown, 8 workers | Workers busy | Decoding per frame | Shown, 4 cores (2 workers) |
|---|---|---|---|---|
| 1024x768, 300 frames | 27.6-29.9 fps | 0.2-0.7 | 8-25 ms | 23.6-27.7 fps |
| 1024x768, 3000 frames | 28.3-29.9 fps | 0.4-0.8 | 10-20 ms | - |
| 1920x1080, 600 frames | 11.1-29.8 fps | 0.7-1.2 | 22-51 ms | 6.7-12.4 fps |

H.264 (High Profile by x264 with B-frames and open groups of 30 pictures, 300 frames at 30 fps, load 6 to 20): 1024x768 at 12 Mbit/s
29.9 fps shown in each of three runs, 0.6-0.7 workers busy, 16-17 ms a frame, and 29.9 with two workers; 1920x1080 at
27 Mbit/s 26.2 fps in one run, 36 ms a frame.

With 4 cores the software WebGL shares those cores with the decoding. These were measured while playing still dropped the
frames it was late for; now it waits for them, so where decoding is slower than the rate the shown rate is decoding's and the
difference is stalls.

`node bench/movie.mjs clip.dcm ...` saves each file's movie through the Save Movie dialog. One JSON line per file: the time,
the movie's size, and the memory of the page's process (its workers included) before and at its most. On the same machine,
1,200 frames of 1024x768 took 100 s at a load of 26, made 33 MB, and the page went from 701 to 1,052 MB.

## MPR

```sh
node bench/mpr.mjs [--slices 400] [--size 512] [--runs 3] [--syntaxes htj2k,native] [--states cold,frames,volume] [--modes protocol,toolbar]
BENCH_CPUS=0,1 taskset -c 0,1 node bench/mpr.mjs ...     # as on a computer with 2 cores
```

Opens a synthetic CT (`make_ct.mjs`: 400 axial slices of 512 x 512, 16-bit signed, uncompressed and HTJ2K lossless, made once
under `$BENCH_OUT/mpr-ct`) from a host's storage (`src/testing/fake-storage.js`, the page's private file system) in the
viewer itself (`mpr.html`, `mpr-page.js`). Mode `protocol`: a host's protocol opens it as axial, coronal and sagittal panes;
`toolbar`: it opens as a stack and MPR is chosen on it once the layout is ready. States: `cold` (nothing prepared), `frames`
(what the preparer plans by default: index, thumbnails, decoded frames) and `volume` (that and the series' MPR volume, plan's
`volumes: "mpr"`). One JSON line per syntax, mode and state, the medians of the runs: `firstImageMs` (the viewer's `first-image`),
`planesMs` (until every MPR pane draws its whole plane from the volume on the GPU; `toolbar`: from the click), `layoutReadyMs`,
`uploadMb` (what the page gave WebGL to upload), `volumeTextures` (3D textures made), `longestTaskMs` (the longest task of the
main thread from `study-opening` to `planesMs`; `longTaskAt` in each run lists them, ms from mount), and `steps` (when the MPR
steps began and ended).

A Ryzen 9 9950X (12 cores, no GPU: WebGL in software), 2026-12-21, medians of 3 runs, before (the stored volume read, but the
volume uploaded in one go, every pane waiting for it whole) and after (uploaded in tasks of 20 ms from the slice looked at,
each pane drawing as far as its slices are in, the stack's image of the axial plane shown meanwhile):

| Cores | Mode | Syntax | State | First image (ms) | All planes (ms) | Longest task (ms) |
|---|---|---|---|---|---|---|
| 12 | protocol | HTJ2K | cold | 1755 -> 1192 | 1698 -> 1613 | 778 -> 84 |
| 12 | protocol | HTJ2K | frames | 1211 -> 191 | 1161 -> 934 | 799 -> 81 |
| 12 | protocol | HTJ2K | volume | 1071 -> 185 | 1021 -> 870 | 782 -> 79 |
| 12 | protocol | uncompressed | cold | 1546 -> 1121 | 1480 -> 1500 | 743 -> 82 |
| 12 | protocol | uncompressed | frames | 1178 -> 190 | 1131 -> 845 | 808 -> 79 |
| 12 | protocol | uncompressed | volume | 1174 -> 180 | 1117 -> 827 | 834 -> 77 |
| 12 | toolbar | HTJ2K | cold | 528 -> 460 | 1219 -> 984 | 764 -> 89 |
| 12 | toolbar | HTJ2K | frames | 164 -> 165 | 953 -> 668 | 775 -> 74 |
| 12 | toolbar | HTJ2K | volume | 164 -> 158 | 890 -> 650 | 765 -> 73 |
| 12 | toolbar | uncompressed | cold | 440 -> 559 | 1131 -> 1200 | 740 -> 113 |
| 12 | toolbar | uncompressed | frames | 180 -> 195 | 911 -> 717 | 783 -> 88 |
| 12 | toolbar | uncompressed | volume | 163 -> 173 | 837 -> 733 | 770 -> 81 |
| 2 | protocol | HTJ2K | cold | 4853 -> 3445 | 4694 -> 4926 | 1804 -> 113 |
| 2 | protocol | HTJ2K | frames | 2705 -> 350 | 2577 -> 2691 | 1918 -> 114 |
| 2 | protocol | HTJ2K | volume | 2541 -> 334 | 2402 -> 2406 | 1950 -> 107 |
| 2 | protocol | uncompressed | cold | 4179 -> 2696 | 4028 -> 4195 | 1793 -> 116 |
| 2 | protocol | uncompressed | frames | 2842 -> 349 | 2712 -> 2786 | 1936 -> 109 |
| 2 | protocol | uncompressed | volume | 2443 -> 370 | 2310 -> 2447 | 1903 -> 112 |
| 2 | toolbar | HTJ2K | cold | 872 -> 860 | 3821 -> 3933 | 1761 -> 165 |
| 2 | toolbar | HTJ2K | frames | 291 -> 301 | 2210 -> 2241 | 1798 -> 114 |
| 2 | toolbar | HTJ2K | volume | 283 -> 284 | 1971 -> 1887 | 1808 -> 100 |
| 2 | toolbar | uncompressed | cold | 653 -> 633 | 3188 -> 3133 | 1724 -> 99 |
| 2 | toolbar | uncompressed | frames | 312 -> 298 | 2357 -> 2250 | 1813 -> 98 |
| 2 | toolbar | uncompressed | volume | 327 -> 309 | 1914 -> 1934 | 1794 -> 108 |

One volume texture (200 MB) in every case, one upload for the three panes. The long tasks left are the viewer's own opening
(its first 50 to 150 ms) and, at about 55 ms, the first plane draw; no task of the upload is. In software WebGL the GPU's
work is the CPU's: on 2 cores the upload's tasks and the GPU's share them, so the planes are whole no sooner than before.

## Cine

```sh
mkdir -p $BENCH_DATA/cine
node bench/make_cine.mjs $BENCH_DATA/cine/us_jpeg.dcm            # 150 frames of 800x600 colour JPEG baseline at 30 fps
node bench/cine.mjs $BENCH_DATA/cine/us_jpeg.dcm [--seconds 12] [--opens 2] [--cores n] [--gpu]
taskset -c 0,1 node bench/cine.mjs $BENCH_DATA/cine/us_jpeg.dcm --cores 2   # as on a computer with 2 cores
```

`make_cine.mjs` writes a synthetic ultrasound-like loop (speckle in a fan, a moving arc and a colour box; 22 MB as YBR_FULL_422
JPEG baseline). `cine.mjs` opens a file in the viewer itself in one browser profile `--opens` times (the first is cold, the next
ones have its frame index), presses Play as soon as the first frame is drawn, and records every new frame drawn. One JSON line
per open: `openMs`, `firstMoveMs` (from Play until the next frame is drawn: buffering included), `firstPassFps` (frames drawn
per second from Play until the playhead first comes round to where it started), `firstPassSkipped` (frames of that pass never
drawn; `firstPassComplete` false when it didn't come round before the end), `stalls` and `stalledMs` (times, and how long in all, playing waited for a frame after it had started), `reach90Ms` (from Play until a second holds 90 % of the nominal
rate; 1000 is the earliest it can be), `steadyFps` (the last half of the recording), `longestGapMs`, and whether it played from
the frame stack (`stack`) by the clock (`clock`).

History, superseded by the second table below (the clock no longer skips frames): a Ryzen 9 9950X (12 cores, no GPU: WebGL
in software), 2026-12-21, the file above at 30 fps, medians of the cold and second open. "Before" is v0.34.0, where a colour JPEG baseline image is rendered frame by frame (decoded, windowed, encoded to JPEG
again and decoded by the page) with a window of 24 frames prefetched; "after" plays it from the frame stack by the clock:

| | First pass, fps | Skipped | Reaches 90 % | Steady, fps | Opening |
|---|---|---|---|---|---|
| 2 cores (`taskset -c 0,1 --cores 2`), before | 17.1 | 0 | 9.4 s | 24.3-25.2 | 395 ms |
| 2 cores, after | 28.3-28.7 | 6-8 | 1.1 s | 30.2 | 350 ms |
| 2 cores, the page told it has 12 (`--cores 12`), before | 27.5-28.2 | 0 | 1.0-1.5 s | 30.3 | 900 ms |
| 2 cores, told 12, after | 28.1-28.5 | 7-9 | 1.2 s | 30.2 | 590-660 ms |
| 12 cores, before | 30.1-30.3 | 0 | 1.0 s | 30.3 | 260-330 ms |
| 12 cores, after | 29.5 | 2 | 1.0 s | 30.2 | 175-220 ms |

The frames skipped after are those of the first second, while the first slabs are decoded; before, a frame that came late
held the next ones back instead (no frame is dropped, but the loop slows down: 17 fps on 2 cores, for good on a slower one).

Since then the clock of a cine that isn't a video never skips a frame: it buffers about a second of decoded frames on Play and
stalls, rather than drops, when decoding falls behind. The same machine and file, three opens on 2 cores, two otherwise:

| | Play to first move | First pass, fps (from Play) | Skipped | Stalls | Reaches 90 % | Steady, fps | Opening |
|---|---|---|---|---|---|---|---|
| 2 cores (`--cores 2`) | 418-431 ms | 27.6-27.8 | 0 | 0 | 1.3 s | 30.0-30.2 | 345-391 ms |
| 2 cores, told 12 | 384-416 ms | 27.2-27.7 | 0 | 0 | 1.3-1.5 s | 30.0-30.2 | 653-669 ms |
| 12 cores | 178-208 ms | 29.0-29.1 | 0 | 0 | 1.0-1.1 s | 30.0-30.2 | 198-231 ms |

The first pass counts the buffering: 150 frames in 5.4 s on 2 cores, of which 0.4 s is the wait before the first move.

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
| `source_{cold,warm}` | The real viewer path: `createWasmSource({provider})` over the one file. `readyMs` (workers, header pass, frame index), `firstMs` (`studies.imageTexture` of frame 0; a WSI: its centre tile), `allMs` (`studies.imageStackTexture` of every frame; a stack of at least `source.stackSlabMinBytes` (256 MiB) in slabs of `floor(stackSlabBytes / frameBytes)` frames, all asked at once, as the viewer asks for it; `slabs` is their count, 0 for one whole-stack request; a WSI: 60 centre tiles at once), `routes` (the stage's `stats.routes` delta), `decodes`, `wholeReads`, `frameIndex`. Cold: page cache evicted and an empty in-memory frame-index cache; warm: that cache (the index comes from it), file cached. A JPEG-baseline colour WSI is `COLOR_PASSTHROUGH_ELIGIBLE` for `imageTexture`, so its tiles go through the source's frame op as WSI tile requests (`icc: "ignore"`), `via: "frame"` (decided before timing). A WSI's centre tile (`firstMs`) is also one of the `allMs` tiles, and is decoded again there |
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

## Phase 3 results

Recorded 2026-12-13: `results/2026-12-13-phase3.json` (`run.mjs`) and `results/2026-12-13-phase3-gates.txt` (`gates.mjs
--baseline results/2026-12-11-full.json`).

**Machine: a 12-core test machine, not the reference laptop.** A VM with 12 of the 16 cores of an AMD Ryzen 9 9950X (lscpu model
name) and 24 GB, Linux, Node v22.24.0, headless Chromium with no GPU: WebGL is ANGLE on SwiftShader (software). The
section 3 values (and the 2026-12-11 baseline) are the reference laptop's (Intel Meteor Lake, Mesa GPU), so the verdicts
below are read against section 3 with that caveat: decode-bound numbers compare fairly, upload-bound ones (G5) carry
the software GL. The owner may re-run on the laptop (`BENCH_MACHINE="reference laptop" node bench/run.mjs ...`).

| Gate | Dataset, measure | Section 3 | Gate | Measured (test machine) | Verdict |
|---|---|---|---|---|---|
| G1 | `tomo_htj2k.dcm` `decode_framedecoder.mean` | 333 ms | <= 120 ms | 70.8 ms | PASS |
| G2 | `tomo_jls.dcm` `decode_framedecoder.mean` | 358 ms | <= 120 ms | 125 ms | FAIL (recorded, not blocking) |
| G3 | `3DHISTECH-2` `indexFrames_4m_cold.ms` | 750 ms | <= 1,000 ms | 42.3 ms | PASS |
| G4 | `3DHISTECH-2` `pipe_frs_imagedecoder_cold` first / all | 17 / ~60 ms | <= 25 / <= 75 ms | 22.1 / 57.9 ms | PASS |
| G5 | `3DHISTECH-1` `pipe_frs_imagedecoder_cold` all | ~145 ms | <= 180 ms | 223 ms | FAIL |
| G6 | `tomo_htj2k.dcm` `source_cold` first / all | 0.6 s / 5.5 s | <= 121 / <= 2,000 ms | 109 / 1,161 ms | PASS |
| G7 | `tomo_raw.dcm` `source_cold` first / all | 65 / 300 ms | <= 100 / <= 600 ms | 32.2 / 810 ms | FAIL (all) |
| G6 | 2026-12-13, after final-review fixes: `tomo_htj2k.dcm` `source_cold` first / all | 0.6 s / 5.5 s | <= 121 / <= 2,000 ms | 117 / 1,009 ms | PASS |
| G7 | 2026-12-13, after final-review fixes: `tomo_raw.dcm` `source_cold` first / all | 65 / 300 ms | <= 100 / <= 600 ms | 43.7 / 520 ms | PASS |
| G8 | `CMU-1-JP2K-RCT-v2` `decode_framedecoder.mean` | 9 ms | <= 9 ms | 4.9 ms | PASS |
| R1 | `tomo_j2k.dcm` decode mean, `source_cold` first / all | 1,107 ms / 15 s | recorded | 576 ms; 623 / 5,234 ms | REC |

Notes on the misses (findings for the owner; no code was tuned to pass):
- **G2** (JPEG-LS, 125 ms against 120): the phase 3 ruling makes G1/G2 recorded, not blocking. JPEG-LS went from 358 ms
  (section 3, the old `exportFrameTexture` path) to 125 ms; the Task 4 and Task 11 numbers below are what remains.
- **G5** (3DHISTECH-1, 1024 px tiles, 223 ms against 180): the decodes take 1.6 ms a tile; `uploadCallMsTotal` is
  160 ms of the 223, the 60 RGBA `texSubImage3D` calls on SwiftShader. The same stage's upload on the laptop's GPU is the
  number the gate was set from; this machine can't measure it.
- **G7** (`tomo_raw.dcm` all, 810 ms against 600): the first frame is 32 ms; the whole 981 MB stack comes in 20
  slabs of 3 frames (the stack is over the source's 768 MiB stack limit, so it can't be asked for whole). The 2026-12-11
  value (334 ms) was a whole-file read on the old path.
- **After the final-review fixes** (the two "after final-review fixes" rows; tomo stages only, same machine:
  `results/2026-12-13-phase3-final-fixes.json` and `-gates.txt`): the decode worker sends each frame's stored min/max,
  so the page no longer rescans every layer for the stack's window, and the texture cache copies a stack only on a hit.
  G7 all 810 -> 520 ms (PASS); G6 all 1,161 -> 1,009 ms. The first frames (G7 32 -> 44 ms, G6 109 -> 117 ms) now
  include the worker's min/max scan of the frame and stay within their gates. The remaining page-side cost is the
  stack's assembly into one buffer, which removing needs per-layer uploads in the renderer (phase 4).
- The WSI source numbers come through the source's internal `_frame` op for the two JPEG slides (`via: "frame"`: their
  tiles are `COLOR_PASSTHROUGH_ELIGIBLE` for `imageTexture`): 3DHISTECH-2 first / all 3.0 / 30.8 ms, 3DHISTECH-1
  9.2 / 46.4 ms. CMU-1-JP2K-RCT-v2 goes through `imageTexture` (`via: "imageTexture"`), 17.3 / 85.3 ms, all 60 tiles on
  the `legacy` route (the slide has an ICC profile, which the 2D viewer applies through the legacy route).
- Every file was read frame by frame: `wholeReads` is 0 in every source stage.

Decisions this phase's numbers rest on:
- **Task 4 (wasm optimisation level):** the codec crates and the dcmnorm frame path at `opt-level = 3` in the
  `wasm-release` profile (the rest of the wasm stays at `s`), and `wasm-opt -O3` in `bindings/wasm/build.sh` (was `-Os`): HTJ2K 179 -> 127 ms in Node (about 114-117 ms in Chromium), JPEG-LS
  213 -> 200 ms (about 190 ms), gzipped .wasm +9% (rule: <= 115%), on the reference laptop under load
  (`results/2026-12-12-phase3-codec.json`). The JPEG-LS lookup table is kept for <= 8-bit data.
- **Task 11 (simd128 bundle):** not shipped: HTJ2K 78.7 -> 56.0 ms (-28.9%), JPEG-LS 122.9 -> 120.8 ms (-1.7%); the
  rule needs -20% on both (the test machine, `results/2026-12-13-phase3-simd.json`).

