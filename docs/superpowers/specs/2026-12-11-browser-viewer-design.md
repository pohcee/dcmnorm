# dcmnorm Viewer: a full browser-side DICOM viewer on dcmnorm-wasm

Status: design, 2026-12-11. Owner: Jason Klotzer. Builds on the SafeBridge local viewer (`safebridge/src/web/sb-website`,
local mode, #1510-#1535); both codebases are ours, so code moves freely and is relicensed Apache-2.0 here.

## 1. Intent

Put a complete, entirely browser-side viewer for reading **and** creating DICOM objects next to dcmnorm, as a second
demo beside today's wasm demo. It shows what dcmnorm-wasm can do at full scale: CT/MR/PET with MPR, 3D and fusion,
mammography and tomosynthesis, whole-slide pathology, SR/KOS/PR/PDF, and measurements and key images saved as DICOM.

It is also the **future SafeBridge viewer**. After a few open-source iterations SafeBridge replaces its own viewer with
this one. Anything built here must be reconsumable by SafeBridge once SafeBridge changes how it delivers images and
metadata (to an OPFS cache it fills from its server). So the viewer is a package with two pluggable seams:

- **read:** where study bytes come from. Here: files or a folder the user picks. SafeBridge: its OPFS cache.
- **write:** where created objects go. Here: DICOM files next to the source. SafeBridge: its server.

It must **feel instant**, including for multi-GB slides and large tomosynthesis.

## 2. Goals, non-goals, anti-goals

Goals
- Feature parity with the SafeBridge viewer's local mode. Also create and save **every object the SafeBridge viewer
  creates**, as DICOM files the viewer re-reads: measurement GSPS, Key Object Selection, Spatial Registration,
  report SR (plus its snapshot SC and encapsulated PDF).
- DICOM WSI viewing: VL Whole Slide Microscopy, TILED_FULL and TILED_SPARSE, JPEG / JPEG 2000 / HTJ2K tiles, multi-GB
  files, pyramids split across files, ICC colour, optical paths and focal planes.
- Large studies open without reading whole files: first image in under ~100 ms for WSI, and the first tomo slice as
  fast as one frame can be decoded.
- No server. No request leaves the page's origin; the page works offline as a PWA.
- Two demos: **dcmnorm Viewer** (this) and **dcmnorm Playground** (today's demo, refocused on the toolkit).

Non-goals (v1)
- The SafeBridge reporting *workflow*: templates, sign and addenda, critical results, dictation, HL7, worklist,
  reading state, study notes, metrics, multi-user working-set merge. These stay SafeBridge plugins on the seams below.
- Video transfer syntaxes (MPEG-2/H.264/HEVC). There is no ffmpeg in wasm; they show "can't play" as today.
- A server-side render tier (server MPR reformat, MP4 export, lossy-first streaming).
- Rewriting the UI framework. jQuery 2 / Bootstrap 3 stay vendored for v1 and are replaced gradually later.

Anti-goals: these would be failures even if everything else worked.
- Copying whole multi-GB files into memory or OPFS before the first image.
- Any SafeBridge name, logo, URL, private creator or tenant concept left in the generic package. Read-compatibility
  with existing SafeBridge-made objects is fine.
- A fork that SafeBridge can't take back: generic code depending on SafeBridge globals, or SafeBridge needs
  hard-coded into the viewer.

## 3. Performance analysis (measured 2026-12-11)

Machine: Intel Meteor Lake laptop, iGPU (ANGLE GL), NVMe SSD, 22 threads. Headless Chromium 1248 with the real GPU.
dcmnorm-wasm 0.26.0. Pool of 8 workers. Cold means the OS page cache was evicted (`posix_fadvise DONTNEED`).
Data:
- OpenSlide CC0 DICOM slides:
  - 3DHISTECH-2: 1.0 GB level, 25,264 JPEG tiles of 512 px, sparse, **no offset table**.
  - 3DHISTECH-1: 283 MB, 3,304 JPEG tiles of 1024 px.
  - CMU-1 JP2K: 715 MB, 23,220 J2K tiles of 256 px.
- Synthetic tomosynthesis: 60 frames of 2457×3328×12-bit; native 981 MB; JPEG-LS / J2K / HTJ2K lossless ≈ 475-500 MB.

| Stage | Result | Consequence |
|---|---|---|
| Random tile read, `File` (FileReaderSync / `slice().arrayBuffer()`) | 0.2-0.4 ms p50, 0.3-1.0 ms p95, cold ≈ warm | Reads are not the bottleneck. No need to copy local files. |
| Random tile read, OPFS read-only sync handle | 0.05-0.1 ms | Faster, but saves under 1 ms per tile. |
| Copy into OPFS | 580-1,120 MB/s (about 1 s per GB) | Affordable when needed (archives, slow media, SafeBridge cache), never required. |
| End to end, 60 tiles, read `File` vs OPFS | Same within noise (decode and upload dominate) | Read from the user's files. |
| Index scan, no BOT, 25k fragments: 8-byte reads | 6.5 s | Unacceptable. |
| Same with 64 KB / 1 MB / **4 MB** windows | 4.0 s / 1.2 s / **0.75 s** | Windowed scan, cached in IndexedDB, coarse levels first. |
| Header with 25k PerFrameFunctionalGroups items | 430 ms | Acceptable. Done once per open. |
| JPEG tile decode, 512 px: `ImageDecoder` / `createImageBitmap` / wasm | 0.5 / 1.7 / 3.9 ms | The browser decodes JPEG 3-8× faster than wasm. |
| Upload to GPU per 512 px tile: VideoFrame / ImageBitmap / raw RGBA / raw RGB | 1.6 / 0.8 / 0.35 / 0.12 ms | Upload raw bytes, not image objects. |
| **60 tiles end to end** (512 px), best of each path | `ImageDecoder` → `copyTo` RGBA in worker → raw upload: **~60 ms**, first tile 17 ms; bitmap 66-73; wasm 92-128; VideoFrame upload 110 | **Winner: ImageDecoder + copyTo.** |
| Same, 1024 px tiles | ImageDecoder + copyTo **~145 ms**; bitmap ~205; wasm ~300; VideoFrame ~400 | Same winner. |
| J2K tile 256 px, wasm | 9 ms mean, 21 ms p95; 60 tiles in ~157 ms | Fine with coarse-first ordering. HTJ2K is faster still. |
| Tomo frame 8 MP 16-bit, wasm `exportFrameTexture` | HTJ2K 333 ms, JPEG-LS 358 ms, J2K 1,107 ms | **The real bottleneck.** The current path decodes through f64/f32/quantize/gzip (about 115 MB of temporaries per frame). |
| Tomo end to end, 60 frames, 8 workers | HTJ2K first 0.6 s, all 5.5 s; J2K first 1.5 s, all 15 s; native first 65 ms, all 0.3 s | Needs a direct-to-u16 frame decoder, and the displayed slice first. |
| Tomo R16UI slice upload (16 MB) | about 2 ms | Upload is negligible. |
| CT volume 512×512×400, R16UI staging → R16F on the GPU | 107 ms; CPU half-float LUT 289 ms; plain R16UI 82 ms | Keep SafeBridge's GPU conversion. VR is not the bottleneck. |

The benchmark harness that produced these numbers becomes `viewer/bench/` (section 10), so regressions are measurable.

Observations that shape the design
- Opening is the slow part, not viewing: the index scan, the header parse, and a 16-bit decode path built for the wire.
- The browser's JPEG decoder plus a raw upload beats everything for WSI. wasm handles J2K/HTJ2K/JPEG-LS/RLE, and any JPEG the
  browser would colour-convert wrongly.
- WebGL2 here has `MAX_3D_TEXTURE_SIZE` 2048, so a 2457×3328 tomo cannot be a 3D texture. Tomo stays a 2D frame stack
  (R16UI texture array) as SafeBridge does. VR remains for CT/MR-sized volumes.
- An OPFS sync handle locks its file unless it is opened `{mode: "read-only"}` (Chrome 121+). Several workers read through
  read-only handles.

## 4. Approaches considered

Reading large studies
1. **Read the user's files in place, with a frame index (chosen).** The user picks files or a folder. A windowed scan
   builds a per-file frame index (EOT, else BOT, else a fragment scan), cached in IndexedDB (key and contents: section
   5.2). Workers read exact frame bytes. Fastest to first image and no extra disk. The
   measurements show OPFS reads gain under 1 ms per tile, which decode time swamps.
2. *Always copy into OPFS.* Uniform storage that persists in every browser. It costs about 1 s per GB before the first
   image, doubles disk use, and leaves patient data on the machine. Rejected as a default. OPFS stays a **provider**:
   SafeBridge's cache, and here for archive contents and an optional "keep this study".
3. *Copy into OPFS split into frame or tile files.* Simplest reads, but a custom storage format and the most work, for no
   measured gain over (1). Rejected.

Decoding WSI tiles
1. **`ImageDecoder` in the worker, `copyTo` RGBA, transfer, raw `texSubImage3D` (chosen).** Measured fastest, with low
   main-thread cost.
2. *`createImageBitmap` and upload the bitmap.* Next best; the main-thread upload costs about 2.3× more. This is the
   fallback where `ImageDecoder` is missing (Safari) or fails.
3. *wasm for everything.* Simplest and identical everywhere, but 3-8× slower for JPEG. Used for J2K, HTJ2K, JPEG-LS,
   RLE, and JPEG with RGB-without-transform markers.

Packaging for SafeBridge reuse
1. **A generic package in dcmnorm with read and write seams and named feature plugins (chosen).** SafeBridge imports it.
2. *A cleaned one-way copy.* Faster now, but contradicts the plan to replace SafeBridge's viewer. Rejected.

GPU vs CPU for WSI pan and zoom: **GPU**. Tiles are uploaded once into texture arrays, and pan/zoom only changes uniforms.
A CPU compositor redraws every frame and cannot hold 60 fps on a 4K canvas.

## 5. Architecture

```
viewer/                         npm package "dcmnorm-viewer" (Apache-2.0), plus the demo site
  src/core/                     no DOM: providers, index, decode, sinks, object builders (ES modules)
    providers/                  FileListProvider, DirectoryProvider, OpfsProvider, ZipProvider (read seam)
    index/                      study index (from file-index.js), frame index cache (IndexedDB), WSI pyramid model
    decode/                     worker pool (from decode-pool.js), decode worker, codec routing
    sinks/                      DirectorySink, DownloadSink (write seam)
    objects/                    GSPS, KOS, REG, SR, SC, PDF builders (ported from sb-api render/*), private-tag helpers
  src/viewer/                   the ported UI (classic scripts for v1, as today) + WasmStudySource
  src/wsi/                      the new WSI view: tile scheduler, tile cache, WebGL2 renderer, tools
  app/                          the demo page (index.html, manifest, service worker), dcmnorm branding
  test/                         node --test unit tests; Playwright browser tests
  bench/                        the performance harness (section 3)
bindings/wasm/demo/             becomes the Playground (section 9)
```

### 5.1 Read seam

```ts
interface FileEntry { id: string; path: string; size: number; lastModified: number }
// What a worker needs to read a file synchronously. All variants are structured-cloneable.
type WorkerReadable =
  | { kind: "file"; file: File | Blob }                   // FileReaderSync; also archive entries (Blob slices)
  | { kind: "opfs"; handle: FileSystemFileHandle }        // createSyncAccessHandle({mode:"read-only"})
  | { kind: "bytes"; bytes: Uint8Array };                 // small, in-memory (a host's; cloned into every decode job)
interface StudyFileProvider {
  kind: string;                                           // "files" | "directory" | "opfs" | "zip" | host-defined
  list(signal?: AbortSignal): AsyncIterable<FileEntry>;
  readable(id: string): WorkerReadable | Promise<WorkerReadable>;
  // Optional: a writable sibling location for the write seam (DirectoryProvider exposes its handle).
  directoryHandle?: FileSystemDirectoryHandle;
}
```
- The worker turns a `WorkerReadable` into dcmnorm's `{size, read(offset, length)}`.
- Archive entries (`.zip`, `.tgz`) are `{kind: "file"}` readables over Blob slices: a stored zip entry is a slice of the
  archive File, a compressed one a Blob of its spooled bytes. They are not `bytes`.
- The study index (patient > study > series > instance, flat metadata, frame index) is built once per provider and cached.
- `WasmStudySource` keeps the viewer-facing action contract from `study-source.js`, so the ported UI is untouched. Its
  RenderSocket leftovers move to an optional `stats` object, local textures are no longer gzipped, and the single `server`
  capability splits into named plugins (section 5.4).
- SafeBridge implements `OpfsProvider` (or a ranged-GET provider) and adopts the same source.

### 5.2 Decode path

Per frame:
- A worker reads the frame's span from the frame index.
- It routes by transfer syntax:
  - **JPEG baseline/extended, 8-bit, colour or grey:** `ImageDecoder` → `VideoFrame.copyTo` RGBA → transfer.
    - Fallbacks: `createImageBitmap`, then wasm.
    - Forced to wasm when the photometric/marker combination would decode with the wrong colours (RGB without an Adobe
      transform marker).
    - An ICC profile in the 2D viewer sends colour frames (any codec) to the legacy single-frame route (the texture
      export, which applies it), not just to wasm. WSI ignores ICC on this path; phase 4 applies it in the shader.
  - **Everything else:** dcmnorm-wasm `FrameDecoder` (section 7) into a buffer the worker owns. That is RGBA8 for colour
    and raw stored u16/i16 for grey, with slope/intercept/VOI applied in shaders as today.
- The page uploads raw buffers with `texSubImage3D` into texture arrays.
- Priority: the visible frame or tile first, then neighbours. A request that is no longer visible is cancelled before
  decode. The worker count is `min(hardwareConcurrency - 2, 8)`.
- The frame index cache in IndexedDB holds only byte offsets, pixel layout and per-frame rescale/window numbers, keyed by
  SHA-256 of `[version, wasmVersion, relative path, size, lastModified, salt]`, the salt random bytes made once per
  browser profile. Headers and metadata are never stored, so a
  header is parsed on every open (about 430-900 ms for a 25k-item PerFrameFunctionalGroups header: `indexFrames` and
  `readJson` each parse it once).

### 5.3 Write seam

```ts
interface StoredObject { kind: "gsps"|"kos"|"reg"|"sr"|"sc"|"pdf"; sopInstanceUid: string; studyUid: string;
                         seriesUid: string; bytes: Uint8Array; suggestedPath: string }
interface StudySink {
  kind: string;                                     // "directory" | "download" | host-defined (SafeBridge: "server")
  capabilities: ReadonlySet<StoredObject["kind"] | "draft">;
  store(objects: StoredObject[], opts?: { supersedes?: string[]; signal?: AbortSignal })
    : Promise<{ stored: string[]; failed: { sopInstanceUid: string; error: string }[] }>;
  saveDraft?(studyUid: string, draft: unknown): Promise<void>;   // unsaved working state (localStorage here)
  loadDraft?(studyUid: string): Promise<unknown | null>;
}
```
- **DirectorySink (Chromium):**
  - Folders opened through `showDirectoryPicker` ask `requestPermission({mode: "readwrite"})` on first save.
  - Writes go to `<study folder>/dcmnorm-viewer/<SeriesUID>/<SOPInstanceUID>.dcm`, and each new file is added to the
    index straight away, so the viewer shows it immediately and on reopen.
  - The UIDs come from study metadata, so they are untrusted. DirectorySink sanitises them, and any other
    metadata-derived name, before using them as path segments: a UID segment must be digit components joined by single
    dots (`^[0-9]+(\.[0-9]+)*$`, at most 64 characters, so never `.` or `..`), and anything else is rejected (that object
    fails to store), never rewritten.
- **DownloadSink (Firefox, Safari, or files picked without a folder):** downloads the `.dcm` files, or a zip when
  there are several. Reopening the study together with them shows them.
- Objects are built in the browser (section 6), so a sink only stores bytes. SafeBridge's sink can post bytes (new
  STOW-like route) or keep its JSON route at first. Either way the viewer never knows the difference.

### 5.4 Feature plugins (host-provided, optional)

`protocolStore` (default localStorage), `registrationStore` (default: REG files through the sink), `reporting`
(SafeBridge's workflow UI; the generic viewer has a basic report panel, section 6), `identity` (who is saving; default a
name set in Settings and stored locally), `branding` (name, logo, help URL). Missing plugins hide their UI, as `can()`
gating does today.

## 6. Objects the viewer creates

Ported from SafeBridge's server builders (`sb-api/shared-server/reporting/render/*`, `viewer/registrations.js`) into
`viewer/src/core/objects/`. They produce standard DICOM JSON, which `writeJson` turns into bytes.

| Object | Source of the port | Notes |
|---|---|---|
| Measurement GSPS (all tools; records also in a private JSON element) | `gsps.js`, `dicom-common.js` | Same graphics as today. Records keep the edit round-trip. |
| Key Object Selection | `kos.js` | Add `KeyImages.fromMetadata` so key images rebuild from files (today they come from the server working set). |
| Spatial Registration (manual / DICOM REG edits) | `registrations.js` | Needs a new wasm export `writeSpatialRegistration` (the Rust `build_spatial_registration` exists). |
| Report SR (Comprehensive SR: findings text + measurements) | `sr.js` / `objects.js`, trimmed | A basic report panel: free text plus the findings list, no templates, sign or addenda. |
| Secondary Capture (snapshot) | `sc.js` | "Save image as DICOM" alongside today's PNG. |
| Encapsulated PDF of the report | today server pdfkit | Built in the browser with a small vendored PDF writer. Later phase. |

- **UIDs:** `2.25.<uuid>`, random. The SHA-1-derived UIDs were for server idempotency and are not needed locally.
- **Private data:** creator `DCMNORM VIEWER`, located through the creator (not hard-coded slots). Readers also accept
  `SAFEBRIDGE` and legacy `SB_MEASURE` objects.
- **Identity:** OperatorsName / ContentCreatorName come from the identity plugin.
- **Supersession:** a new save supersedes the same author's previous save of the same kind and series, through the private
  supersede record, as SafeBridge's `supersededSopUids` does. Nothing is ever deleted from the user's folder.

## 7. dcmnorm-wasm additions

1. **`indexFrames(source, {window})`**
   - Returns header facts, a compact header, and per-frame `[offset, length]` spans, from the EOT, else the BOT, else a
     windowed fragment scan (default 4 MB windows).
   - Frames made of several fragments are grouped by codec start markers (JPEG SOI, J2K SOC).
   - Parses the header with `from_reader_deferring` (`stop_at_pixel_data = true`). EOT and BOT give spans directly,
     with spot checks of the item tags and, for codecs with start markers, of the frame's first bytes.
2. **`FrameDecoder`**
   - Built once from `PixelFacts` (part of the `indexFrames` result), not from a header. `decodeInto(span, out)`
     writes stored u16/i16 (grey) or RGBA8 (colour) straight into a caller buffer.
   - No f64/f32 intermediates and no gzip. Applies YBR→RGB and the J2K MCT check as `normalize_decoded_render_attributes`
     does.
   - Target: tomo HTJ2K/JPEG-LS frame ≤ 120 ms (from 333/358), measured by `bench/`.
3. **`describeWsiHeaders(levels)`**
   - The pyramid from compact headers only: levels, optical paths, focal planes, and a dense tile grid
     `(fp, op, row, col) → frame` for TILED_FULL and TILED_SPARSE.
   - Reuses `build_pyramid` and `tile_positions`.
4. **`iccLut3d(header, opticalPath, size = 33)`**: an RGBA8 3D LUT from the ICC profile, using moxcms, for the shader.
5. **`writeSpatialRegistration(spec, sourceJson)`**: a wasm export of `build_spatial_registration`.
6. **Measured experiment, not a commitment:** a second wasm bundle built with `opt-level=3` and `+simd128`, loaded when
   supported. Today the `platform_independent` feature deliberately compiles out JPEG SIMD for identical output. The
   bundle ships only if it wins clearly, and its output differences are documented.

Also added in phase 3, beside `indexFrames` and `FrameDecoder`:
- `frameDecoderSupport(pixel)`: whether `FrameDecoder` takes these pixel facts, and the reason when not.
- `singleFrameObject(header, frameIndex, span, pixel)`: a 1-frame Part 10 object, for the legacy route.
- `planVolume(headers)`: `build_volume`'s geometry and slice order from compact headers only.
- `packStoredLayers(samples, layers, opts)`: stored layers packed as a frame-stack or volume texture, no f32 copy.
- `finishVolume(samples, plan, layers, opts)`: deshear and/or downsample a stored volume, as `pack_volume_texture`.

Each addition gets Rust unit tests, a wasm-bindgen test or Node test, and a `bench/` case.

## 8. WSI view

- **Opening:**
  - Files of one WSI series are grouped into a pyramid, coarsest levels indexed first. The thumbnail or overview level
    is on screen before the base level's index finishes.
  - LABEL / OVERVIEW / THUMBNAIL images show in the series panel.
- **Rendering:**
  - WebGL2. Tiles live in RGBA8 `TEXTURE_2D_ARRAY` pages (2048 layers per page at most, sized from GPU memory).
  - A tile cache sits over the pages with LRU eviction, and a frame shows the best resident level for each screen
    region, so zooming never shows holes.
  - The ICC 3D LUT is applied in the fragment shader. Sparse tiles missing from the grid draw as background.
- **Scheduling:** visible tiles at the target level, centre-out, after one coarser level as a fallback. Pending requests
  that leave the view are cancelled. Panning prefetches one tile ring.
- **Interaction:** pan and zoom (mouse, wheel, trackpad pinch, keyboard), overview minimap, scale bar from pixel spacing,
  optical path and focal plane selectors, fit / 1:1 / 40× style magnification presets.
- **Tools v1:** length and area measurements in µm/mm. They are kept with the session's measurements and saved as GSPS
  on the base level. A later phase saves Microscopy Bulk Simple Annotations.
- **Fit with the viewer:**
  - A WSI series opens in a pane like any series, but the pane hosts the WSI renderer, chosen by SOP class.
  - Layouts, the series panel and the metadata view work unchanged.
  - Pane linking and MPR don't apply to WSI and are disabled for it.

## 9. The two demos

- **dcmnorm Viewer** (`viewer/app`):
  - Open files, a folder, or a zip; samples; a PWA.
  - Deployed at `https://pohcee.github.io/dcmnorm/viewer/`.
  - Branding is dcmnorm's, with "Not for diagnostic use" kept.
- **dcmnorm Playground** (today's `bindings/wasm/demo`, still at the site root):
  - Keeps the toolkit tabs: tags/JSON, edit/anonymize, transcode, transfer syntaxes, usage.
  - Keeps a single-frame render preview.
  - Drops the cine, MPR and WSI renderers, replaced by "Open in dcmnorm Viewer", which passes the same files.
  - The two link to each other.
- `release.yml` stages the viewer build into `_site/viewer/` beside the Playground.

## 10. Porting the SafeBridge viewer

**Kept as is:** rendering, GPU, MPR, 3D, fusion, measurements, hanging protocols, multi-window, PDF, and the local decode
pool and texture LRU. The full list is in the port map.

**Kept, with SafeBridge parts stripped:**
- `viewport-controller`, `viewport-grid`, `study-store`, `viewer-main`, `measurement-save`, `key-images`,
  `registration-controller`, `hanging-protocol-client`, `series-panel`, `findings-panel`, `study-source`, `wasm-source`,
  `file-index`, `local-shell`.
- The styles, rebranded.
- `cache-manager`, memory backend only.
- `utils`, permissions and escape helpers only.

**Deleted:** `render-socket`, `render-bulk-http`, `study-workspace`, `study-notes`, `reading-bar`, `viewer-metrics`,
`report-adapter`, `report-panel`, `viewer-reporting`, `reading*`, `report-view`, `reporting/*`, `study-warmer`,
`source-sync`, `dicomweb`, `asset-version`, the disc build and the generated-page pipeline.

**Other changes:**
- The `SB`/`sb-` names become `DV`/`dv-` (dcmnorm viewer).
- localStorage keys move to new keys, migrating any old ones once.
- `local/index.html` is no longer generated. `app/index.html` is the hand-edited source.
- The import engine's `cleanDicom` dependency on storage-v2 is reduced to what `file-index` needs.
- `viewer-core` (`study-metadata`, `texture-rules`) moves here and becomes the source of truth. SafeBridge's render-server
  imports it back later.

**Tests:** SafeBridge's local tests come across (`local-*.test.js`, the Playwright local-viewer spec) with fixtures from
`test/files` and a synthetic generator, plus new tests for the seams, object round-trips (build → save → reopen →
displayed and editable), and WSI.

## 11. Delivery phases

Each phase ends green (Rust tests, Node tests, Playwright) and is usable.

1. **Scaffold:** `viewer/` package, test runners, a CI job, Pages staging of an empty viewer. Bring in the benchmark harness.
2. **Port:** the SafeBridge local viewer moved and genericised on the existing decode path. Parity with SafeBridge local
   mode on the ported tests. Pages shows the viewer.
3. **wasm frame APIs:** `indexFrames`, `FrameDecoder`. The decode worker moves onto them, with the `ImageDecoder` route,
   the IndexedDB index cache, and the 1 GiB ceiling removed, except for files dcmnorm must read whole: no File Meta,
   deflated, no Pixel Data, frames that can't be located (`wholeReadMaxBytes`). Benchmarks recorded against section 3.
4. **WSI view:** `describeWsiHeaders`, `iccLut3d`, renderer, scheduler, tools.
5. **Write path:** sinks, identity, the GSPS and KOS builders and their re-read; then SC, REG (with the wasm export), and
   the SR report panel; the PDF last.
6. **Playground:** rename and trim the old demo, cross-links, docs (`docs/viewer.md`, README sections).

SafeBridge adopting the package is follow-on work in the SafeBridge repo.

## 12. Decisions made by Claude (open to correction)

- Names "dcmnorm Viewer" and "dcmnorm Playground"; the viewer lives in `viewer/`, npm `dcmnorm-viewer`, at `/viewer/` on Pages.
- jQuery/Bootstrap stay vendored for v1. Font Awesome is replaced by inline SVG.
- Saved objects go into a `dcmnorm-viewer/` subfolder of the opened folder rather than loose beside source files, so the
  user's own files are never mixed with or overwritten by the viewer's.
- The report in the generic viewer is a basic SR (text plus findings). The full reporting workflow is a plugin.
- WSI measurements are saved as GSPS in v1, with Bulk Simple Annotations later.
- The SIMD bundle is an experiment, gated on measurement.

## 13. Packaging, compatibility and performance gates (settled after review)

- **Package:** npm `dcmnorm-viewer`, published by `release.yml` in lockstep with `dcmnorm-wasm` and depending on that
  exact version.
  - It ships its vendored jQuery/Bootstrap/pdf.js, styles and the app shell.
  - No bundler: files are served as they are, like SafeBridge's local build.
  - A host page calls `DcmnormViewer.start({ provider, sink, plugins, branding })`. Classic-script globals are namespaced
    `DV*`, and nothing outside `DV*` and `DcmnormViewer` is public.
  - SafeBridge consumes it from npm, and its own pinned `dcmnorm-wasm` copy is dropped when it adopts.
- **Saved-object compatibility:** the measurement record JSON keeps SafeBridge's schema and the same private element slots
  (`(0099,xx10)` records, `(0099,xx11)` supersede record). The writer uses creator `DCMNORM VIEWER` and ContentLabel
  `DV_MEASURE`, and the viewer's readers accept both those and SafeBridge's.
  - Today's SafeBridge does **not** read DV-written GSPS: its reader (`measurement-save.js` at `b7e3ed3dd339`) accepts
    only ContentLabel `SB_MEASURE`, whatever the slots.
  - Phase 5 adds `DV_MEASURE` (and creator `DCMNORM VIEWER`) acceptance to SafeBridge's reader, as part of porting
    back. Until SafeBridge carries that change, objects the viewer writes are visible to the viewer only.
- **Performance gates:** the section 3 targets are checked with `viewer/bench/` on the reference laptop, using the OpenSlide
  slides (downloaded and verified by a script) and the synthetic tomo generator. CI runs correctness and a small-fixture
  bench smoke test, not the multi-GB runs.
  - For phase 3, G1/G2 (tomo HTJ2K / JPEG-LS frame decode ≤ 120 ms) are recorded, not blocking.
- **Porting while SafeBridge keeps changing (owner's decision):** the port starts from SafeBridge commit
  `b7e3ed3dd339`, recorded in `viewer/PORTED_FROM.md`. SafeBridge's viewer keeps being developed. Viewer changes
  made there before it switches over are ported across by hand, diffing from that commit, and the recorded commit is
  moved forward each time. The SB→DV renames happen freely here.
- **Server render tier (owner's decision): keep the seam only.**
  - The generic viewer keeps the `StudySource` action contract and its capability-gated paths: lossy-first render,
    `mprReformat`, `movie`, `warm`, and `textureFirst` false. SafeBridge can then plug its `RemoteStudySource` back in from
    its own repo.
  - The implementations (`render-socket.js`, `render-bulk-http.js`) are not ported.
  - A test source with the remote capability set keeps those paths exercised.
