# dcmnorm Viewer, phase 4: the WSI view — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A VL Whole Slide Microscopy series opens in a viewer pane as a GPU-rendered pyramid. It pans and zooms
instantly over multi-GB slides, applies the slide's ICC profile in a shader, has a minimap, a scale bar, optical path
and focal plane selectors, and length and area tools whose records join the session's measurements.

**Architecture:**
- **Rust (`dcmnorm` crate):**
  - `wsi_grid.rs` builds the pyramid and a dense tile grid `(op, fp, row, col) → (instance, frame)` from compact
    headers only. It reuses `wsi.rs`'s `level_info` / `build_pyramid` rules.
  - `icc_lut_3d` samples moxcms's ICC → sRGB transform on an N³ grid.
  - `index_frames` gains `defer_scan`, so a WSI's fragment scan no longer holds up the study list.
- **wasm:** `describeWsiHeaders`, `iccLut3d`, and `indexFrames({deferScanIf})`.
- **Viewer core:**
  - the decode worker gains `wsiDescribe` and `iccLut` ops. Deferred and repeat indexing reuse phase 3's `header` op.
    Tiles use phase 3's `frame` op unchanged
    (`icc: "ignore"`, `output: "pixels"`).
  - `WasmStudySource` gains the `WsiTileSource` methods (`wsiOpen`, `wsiTile`, `wsiIccLut`, `wsiClose`), gated by
    `can("wsi")`.
- **`viewer/src/wsi/` (ES modules, bridged to `globalThis.DVWsi`):**
  - a pure tile scheduler (`plan.js`, `scheduler.js`) and a pure tile cache (`tile-cache.js`);
  - a WebGL2 renderer (`renderer.js`) with RGBA8 `TEXTURE_2D_ARRAY` pages and an ICC `TEXTURE_3D` LUT;
  - `wsi-view.js`, which composes them with the interaction, chrome and tools.
- **Viewer UI:**
  - `study-store.js` classifies pyramid instances as kind `"wsi"`, so the stack, prefetch and MPR paths never see
    them. It splits a WSI series into Slide / Label / Overview / Thumbnail parts.
  - `viewport-controller.js` hosts a `WsiView` in the pane for a Slide part.

**Tech Stack:** Rust 2021 (workspace 0.26.0), moxcms 0.9, wasm-bindgen; plain ES modules + classic scripts (no
bundler); WebGL2 (`TEXTURE_2D_ARRAY`, `TEXTURE_3D`, instanced drawing); WebCodecs `ImageDecoder` (through phase 3's
`frame` op); Node 22 `node --test`; `@playwright/test` 1.64.1 (Chromium).

**Spec:** `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`: §3 (WSI measurements and the winning pipeline),
§4 ("Decoding WSI tiles", "GPU vs CPU"), §5.2, §7.3 and §7.4, §8 (WSI view), §11 phase 4, §13 (gates).
- **Built on phase 3:** `docs/superpowers/plans/2026-12-12-viewer-phase3-frame-apis.md`. Use only its "Interfaces for
  later phases" section and its tasks' Interfaces blocks: `FrameIndex` / `CachedFrameIndex`, the `frame` and `header`
  worker ops, `frame-index-cache.js`, `chooseRoute`, and WasmStudySource's public surface.
- **Phase 5** (`2026-12-12-viewer-phase5-write-path.md`) runs on another branch. Task 12 integrates with it, and is
  skipped when it isn't merged.
- **Format reference:** `2026-12-12-viewer-phase1-2-scaffold-and-port.md`.

## Global Constraints

- **Versions and checks:**
  - Workspace version `0.26.0` everywhere. The vendored wasm is the `bindings/wasm/build.sh` output, copied by
    `npm run sync-wasm`.
  - Rust: `cargo fmt --all --check`, and
    `cargo clippy --release --locked --workspace --all-targets --exclude dcmnorm-node --exclude dcmnorm-python --exclude dcmnorm-java -- -D warnings`.
- **Privacy:**
  - No request leaves the page's origin; the Playwright fixtures enforce this.
  - Nothing new is persisted except frame indexes, through phase 3's cache (offsets only, SHA-256 keys). No tile
    pixels, pyramids or ICC data go to IndexedDB, OPFS or localStorage. The one new localStorage key is the
    `dv-wsi-gpu-mb` override.
- **Anti-goal (§2):** never copy a whole WSI file.
  - Tiles are read one span at a time through the `frame` op.
  - Headers are read as `[0, pixelDataOffset)` only.
  - `stats.wholeReads` must stay 0 across every WSI test.
- **A pyramid instance is never a stack.** `classifyInstanceKind` gives it kind `"wsi"`. Nothing in the stack, prefetch,
  thumbnail-by-frame, MPR, fusion or pane-link paths may request frames of a `"wsi"` instance. Only `src/wsi/` does,
  through `WsiTileSource`.
- **Tile pixels:**
  - Tiles are decoded with `icc: "ignore"` (the shader applies ICC) and `output: "pixels"`.
  - Colour arrives as `rgba8` and is uploaded raw with `texSubImage3D` into `RGBA8` pages (§3, §4).
  - `MONOCHROME1/2` arrives as `uint16` and is mapped to RGBA8 on the page. The map is one slide-wide linear map over
    the BitsStored range, inverted for MONOCHROME1, the same rule as `wsi.rs MonochromeMapping` without a window.
- **Coordinates:**
  - View and records use **base-level total pixel matrix pixels**: continuous, with (0,0) the top-left corner of the
    matrix.
  - Level L maps by per-axis ratios: `sx = base.totalColumns / L.totalColumns`, `sy = base.totalRows / L.totalRows`
    (the `wsi.rs` rule).
- **Texture pages:**
  - RGBA8 `TEXTURE_2D_ARRAY`, one page family per tile size.
  - `layersPerPage = min(2048, MAX_ARRAY_TEXTURE_LAYERS, max(16, floor(budget / tileBytes / 4)))`.
  - Pages are allocated lazily with `texStorage3D`, never past `budget`.
  - `budget` = `localStorage["dv-wsi-gpu-mb"]` MiB if set (clamped to [64, 4096]); else 512 MiB when
    `navigator.deviceMemory >= 8`; else 256 MiB.
- **Scheduling (§8):**
  - Order: the visible tiles of the one-coarser fallback level, then the target level's visible tiles centre-out, then
    a one-tile prefetch ring at the target level.
  - At most `2 × source concurrency` tile jobs are in flight.
  - Jobs no longer wanted are cancelled while queued.
- **Workers:** the worker count is phase 3's `min(hardwareConcurrency - 2, 8)`. Visible tiles go to the pool at
  priority `"interactive"`, the prefetch ring at `"prefetch"`, thumbnails at `"thumbnail"`.
- **Not touched:** no SafeBridge names (`branding.test.js`). The `StudySource` contract and phase 3's ops are only
  extended, never changed.
- **Every task ends green:** `cd viewer && npm run sync-wasm && npm test && npm run test:ui`, plus `cargo test -p dcmnorm`
  for Rust tasks.

## Review Focus

1. **A 25k-tile slide is never treated as a stack or prefetched frame by frame.** Opening the study, showing its
   thumbnail and viewing it at fit decode only the tiles the view needs: no stack texture, no `imageStackTexture`, no
   prefetch task, and `stats.wholeReads === 0`.
   - Test in Task 5 (`buildSeriesList` and prefetch skip `"wsi"`);
   - Test in Task 8 (`fit view decodes only visible tiles`: `stats.routes` total ≤ the planned tile count).
2. **A pan/zoom storm** (a wheel spin through every level, then a fling) must not build an unbounded queue or show
   stale levels for long. In-flight stays ≤ 2 × concurrency, and queued jobs for tiles that left the view are
   cancelled. Test in Task 7 (`zoom storm keeps the queue bounded and cancels`).
3. **Sparse gaps and matrix edges:**
   - missing TILED_SPARSE tiles draw as background (white);
   - edge tiles are clipped at the matrix, so padding (magenta in `sparse_native.dcm` and `pyramid_l2_native.dcm`) never
     shows;
   - outside the matrix is the pane colour.

   Tests in Task 8 (Playwright pixel checks).
4. **GPU memory pressure and context loss:**
   - eviction never removes a tile drawn in the current frame or a pinned coarse tile;
   - when the budget is all in use by visible tiles, the view still draws the fallback level instead of failing;
   - `webglcontextlost` / `webglcontextrestored` rebuilds the pages and re-requests tiles without a console error.

   Tests in Task 6 (`never evicts in-frame or pinned`, `full cache refuses, does not throw`) and Task 8
   (`context loss recovers`).
5. **A bad tile or a bad file in a split pyramid:**
   - one corrupt tile (decode error), or one level file that is truncated, leaves the rest of the slide visible;
   - the failed tile is not re-requested in a loop;
   - the HUD says how many tiles failed;
   - a `FRAME_SPAN_INVALID` re-indexes that level once (`useOffsetTables: false`) and retries.

   Tests in Task 4 (`a span error re-indexes once`) and Task 7 (`failed tiles are not retried`).

---

## Interfaces for later phases (phase 5 integration, phase 6, SafeBridge)

```ts
// dcmnorm-wasm (bindings/wasm/src/wsi_js.rs)
export interface WsiGridLevel extends WsiLevel {   // WsiLevel: the existing describeWsi shape (index, inputIndex, ...)
  inputs: number[];            // header indices merged into this level (same matrix and tile size, different optical paths)
  tilesAcross: number; tilesDown: number;
  grid: Int32Array;            // length opticalPaths * focalPlanes * tilesDown * tilesAcross; frame index, -1 = no tile
  gridInput: Uint16Array | null;  // same length: header index per cell; null when inputs.length === 1
  aligned: boolean;            // every tile starts on a tile-size multiple
  cellOrigins: Int32Array | null; // when !aligned: [col, row] origin (level px) per cell, same cell order
  scaleX: number; scaleY: number; // base.totalColumns / totalColumns, base.totalRows / totalRows
}
// Cell index: ((op * focalPlanes + fp) * tilesDown + ty) * tilesAcross + tx.
export interface WsiOpticalPath { identifier: string; description: string | null;
  icc: { input: number; item: number } | null; }   // where iccLut3d finds its profile; top-level ICCProfile → item -1
export interface WsiPyramid {
  levels: WsiGridLevel[];      // base first
  opticalPaths: WsiOpticalPath[];   // series-wide, in first-appearance order
  focalPlanes: number;         // max over levels
  associated: { input: number; kind: "LABEL" | "OVERVIEW" | "THUMBNAIL"; columns: number; rows: number }[];
  ignored: { input: number; reason: string }[];
  pixelSpacingMm: [number, number] | null;   // base level [row, col]
  seriesInstanceUid: string | null;
}
export function describeWsiHeaders(headers: Uint8Array[]): WsiPyramid;           // throws build_pyramid's messages
export function iccLut3d(header: Uint8Array, item: number, size?: number /* 33 */): Uint8Array | null; // RGBA8, size³*4, r fastest
// indexFrames gains: options.deferScanIf?: { sopClassUids: string[]; minFrames: number }
//   → when a fragment scan would be needed for a matching file: spans null, method null, unsupported "scan_deferred".

// Decode worker ops (added): {id, op, ...} -> {id, ok, result | error}
//   (no indexFile op: a deferred level is indexed by phase 3's header op over that one item without deferScanIf;
//    a FRAME_SPAN_INVALID re-index is the same with useOffsetTables false, ignoreCache true, as phase 3 specifies)
//   wsiDescribe {files: [{id, readable, pixelDataOffset}]} -> WsiPyramid       (reads header bytes only)
//   iccLut      {file: {id, readable, pixelDataOffset}, item, size?} -> {size, data: Uint8Array} | null
//   header      gains msg.deferScanIf (passed to indexFrames); a deferred result has frameIndexFrom "deferred"

// WsiTileSource: implemented by WasmStudySource (can("wsi") === true); a host source may implement it too.
interface WsiHandle { id: string; studyUid: string; seriesUid: string; pyramid: WsiPyramid;
  sopUids: string[];               // per pyramid input index
  baseSopUid: string;              // levels[0].inputs[0]'s SOP: where tool records are stored
  concurrency: number; }
interface WsiTileRequest { level: number; opticalPath: number; focalPlane: number; col: number; row: number }
interface WsiTile { width: number; height: number; sampleFormat: "rgba8" | "uint16"; data: Uint8Array;
  route: string; bitsStored: number; photometric: string }
source.wsiOpen({studyUid, seriesUid}): Promise<WsiHandle>          // memoized per series; coarse levels indexed first
source.wsiTile(handle, req, {priority}): {promise: Promise<WsiTile | null>, cancel(): boolean}  // null: no tile in that cell
source.wsiIccLut(handle, opticalPath, size?): Promise<{size: number; data: Uint8Array} | null>
source.wsiClose(handle): void

// viewer/src/wsi/index.js → globalThis.DVWsi
DVWsi.SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6";
DVWsi.createView({container, source, studyStore, studyUid, seriesUid, hud?}): Promise<WsiView>
DVWsi.thumbnail(source, {studyUid, seriesUid}, {maxDim = 256}): Promise<string | null>   // data: URL
// WsiView: setView({cx, cy, scale}) | getView() | fit() | oneToOne() | setMagnification(m) | setOpticalPath(i)
//   | setFocalPlane(i) | setTool("pan" | "length" | "rect" | "freehand") | focusRecord(id) | handleKey(event) -> bool
//   | destroy() | debug: {stats(), pixelAt(baseX, baseY) -> Promise<[r,g,b,a]>, idle() -> Promise<void>}

// Measurement records of WSI tools (viewer measurement record schema, measurements.js):
// {type: "length" | "rect" | "freehand", space: "image", studyUid, seriesUid, sopUid: handle.baseSopUid,
//  sopClass: DVWsi.SOP_CLASS, frameIndex: 0, frameCount: undefined, instanceNumber, seriesNumber, modality: "SM",
//  points: [[x, y], ...] base matrix px, cal: {calibrated, colMm, rowMm, source: "PixelSpacing"},
//  wsi: {units: "MATRIX", opticalPath, focalPlane}, view: {wsi: {cx, cy, scale}}}
// toRequestMeasurement adds units: "MATRIX" and no frame; imageRecord restores record.wsi from units "MATRIX".
```

---

### Task 1: Rust: `describe_wsi_grid`, the pyramid and dense tile grid from headers

**Files:**
- Create: `src/dicom_io/wsi_grid.rs`, `src/dicom_io/wsi_grid_tests.rs`
- Modify:
  - `src/dicom_io/wsi.rs`: make `pub(crate)`: `level_info`, `build_pyramid`, `items`, `first_item`, `text`, `uint`,
    `float`, `sparse_position`, `z_key`, `sorted_focal_planes`, `optical_path_identifiers`, `frame_optical_path`.
    No behaviour change.
  - `src/dicom_io/mod.rs`: `mod wsi_grid;` plus
    `pub use wsi_grid::{describe_wsi_grid, WsiGrid, WsiGridLevel, WsiOpticalPath, WsiAssociated};`

**Interfaces:**
- Consumes: `WsiLevelInfo` and `build_pyramid`'s level rules (`wsi.rs`).
- Produces:
  ```rust
  pub struct WsiOpticalPath { pub identifier: String, pub description: Option<String>, pub icc: Option<(usize, i32)> } // (input, item; -1 top level)
  pub struct WsiGridLevel { pub info: WsiLevelInfo, pub inputs: Vec<usize>, pub tiles_across: u32, pub tiles_down: u32,
      pub grid: Vec<i32>, pub grid_input: Option<Vec<u16>>, pub aligned: bool, pub cell_origins: Option<Vec<i32>>,
      pub scale_x: f64, pub scale_y: f64 }
  pub struct WsiAssociated { pub input: usize, pub kind: &'static str, pub columns: u32, pub rows: u32 }
  pub struct WsiGrid { pub levels: Vec<WsiGridLevel>, pub optical_paths: Vec<WsiOpticalPath>, pub focal_planes: usize,
      pub associated: Vec<WsiAssociated>, pub ignored: Vec<(usize, String)>, pub pixel_spacing_mm: Option<[f64; 2]>,
      pub series_instance_uid: Option<String> }
  pub fn describe_wsi_grid(objects: &[&DefaultDicomObject]) -> Result<WsiGrid, RenderError>;
  ```
- Rules:
  - **Inputs:**
    - Inputs whose SOP class is not WSI go to `ignored` with "not a whole slide image".
    - ImageType value 3 `LABEL` / `OVERVIEW` go to `associated` and are not levels.
    - `THUMBNAIL` goes to `associated` **and** stays a level.
    - Mixed SeriesInstanceUIDs → `build_pyramid`'s error.
  - **Merging and optical paths:**
    - Same `(totalColumns, totalRows, tileColumns, tileRows)` instances merge into one level.
    - The series-wide optical path list is the union of every input's `OpticalPathSequence` identifiers, in first
      appearance order. An input with no identifiers contributes path `""`.
    - When two merged instances both claim the same `(op, fp)` cell set, the later goes to `ignored` with "duplicate
      level".
    - A level's `focal_planes` is the input's own count (TILED_FULL `TotalPixelMatrixFocalPlanes`; sparse: distinct
      z). The pyramid's is the max over levels.
  - **Grid cells:**
    - TILED_FULL: frame order (column fastest, then row, then focal plane, then the input's own optical path order),
      as in `tile_positions`. Each input-local path maps to its global index by identifier.
    - TILED_SPARSE: the cell is `floor(col / tileW), floor(row / tileH)` of `sparse_position`. The plane comes from
      `z_key` in the sorted z list. The path comes from `frame_optical_path`, or path 0 when the input has one path.
    - When two frames land in one cell, the later frame wins (`render_wsi`'s no-downsample rule).
    - `aligned` is false if any sparse origin is not a tile multiple. `cell_origins` is then filled for every cell
      (the implied origin where there is no frame).
  - **ICC:** `icc` for a path is the first input whose matching `OpticalPathSequence` item has a non-empty
    `ICCProfile`; else a top-level `ICCProfile` (item -1); else `None`.
  - **Overflow:** grid sizes use checked multiplication. Over 2²⁸ cells → `RenderError` "tile grid too large".

- [ ] **Step 1: Failing tests** in `wsi_grid_tests.rs`, reading only headers (`read_until_pixel_data` / the
  `from_reader_deferring` helper `describe_wsi_files` uses) of `test/files/wsi_synth/*`:
  - `pyramid_three_files`:
    - `pyramid_l0/l1/l2` in the scrambled order `[l2, l0, l1]` give 3 levels, base first;
    - `scale_x` is 1, 2, 4 and `scale_y` is 1, 2, 750/188;
    - tiles across/down are 4×3, 2×2, 2×2;
    - every grid cell ≥ 0, with level 0 cell `(tx 3, ty 2)` = frame 11;
    - `grid_input` is `None`, and the level's `inputs` are `[1]`, `[2]`, `[0]`;
    - `pixel_spacing_mm` is `[0.0005, 0.0005]`.
  - `sparse_cells`: `sparse_native.dcm` gives 5×3 cells.
    - Cells `(1,1)`, `(4,0)`, `(2,2)` are -1.
    - The overlap frame at x=192 is not aligned, so `aligned == false` and `cell_origins[(1,0)] == [192, 0]`. It is
      the later frame of the two that start in cell (1,0).
    - Every other cell's frame matches the frame whose `PlanePositionSlide` gives that origin.
  - `focal_planes_full`: `full_mono_2planes.dcm` → `focal_planes == 2`; cell `(fp 1, tx 0, ty 0)` = frame 20.
  - `label_and_overview`:
    - an in-test copy of `pyramid_l2_native` with ImageType `ORIGINAL\PRIMARY\LABEL\NONE`, and one with `OVERVIEW`,
      given beside the pyramid;
    - → `associated` lists them (kind, columns, rows), and they are not levels.
  - `merged_optical_paths`: two in-test copies of `pyramid_l0_jpeg`'s header, with OpticalPathIdentifier `"1"` and
    `"2"` → one level, `inputs` `[0, 1]`, 2 optical paths, `grid_input` of op 1's cells all 1.
  - `icc_location`: `test/files/wsi.dcm` → path 0's `icc == Some((0, 0))` (its nested profile).
  - `rejects`: a CT header → `ignored`, and the error "none of the inputs is a pyramid level" when nothing is left;
    mixed series → the `build_pyramid` message.
- [ ] **Step 2:** `cargo test -p dcmnorm wsi_grid`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `describe_wsi_grid` in `wsi_grid.rs`. Run one pass over the per-frame items per input;
  don't call `tile_positions` per plane.
- [ ] **Step 4:** `cargo test -p dcmnorm wsi_grid region` (the existing region tests must not change), then fmt and
  clippy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(wsi): describe_wsi_grid - pyramid, optical paths and a dense tile grid from headers`.

### Task 2: Rust: `icc_lut_3d`

**Files:**
- Modify: `src/dicom_io/wsi_grid.rs` (add the function), `src/dicom_io/wsi_grid_tests.rs`, `src/dicom_io/mod.rs`
  (re-export).

**Interfaces:**
- Consumes: `render.rs icc_profile_to_srgb_transform` / `IccTransform::transform` (already `pub(crate)`).
- Produces: `pub fn icc_lut_3d(object: &DefaultDicomObject, item: i32, size: usize) -> Result<Option<Vec<u8>>, RenderError>`.
  - `item >= 0` reads `OpticalPathSequence[item].ICCProfile`; `-1` reads the top-level `ICCProfile`.
  - `Ok(None)` when the profile is absent or moxcms can't build a transform.
  - `size` must be in `2..=65`, else `RenderError`.
  - Layout: RGBA8, `index = ((b * size + g) * size + r) * 4`. Grid value `v` of `size` steps is
    `round(v * 255 / (size - 1))`. Alpha is 255.

- [ ] **Step 1: Failing tests:**
  - `icc_lut_srgb_is_identity`: an in-test object with an sRGB profile (`moxcms::ColorProfile::new_srgb().encode()`),
    size 17 → every entry within ±1 of its grid input.
  - `icc_lut_matches_transform`: a Display P3 profile (as `region_tests.rs:943` builds it), size 33 → each entry equals
    `IccTransform::transform` of that grid RGB exactly.
  - `icc_lut_none`: no profile → `None`; garbage profile bytes → `None`; size 1 and 66 → `Err`.
  - `icc_lut_wsi_fixture`: `test/files/wsi.dcm` item 0 → `Some`, with length `33³ × 4`.
- [ ] **Step 2:** `cargo test -p dcmnorm icc_lut`. Expected: FAIL.
- [ ] **Step 3:** Implement. Transform all grid points in one buffer through `IccTransform::transform`.
- [ ] **Step 4:** `cargo test -p dcmnorm icc_lut`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(wsi): icc_lut_3d - RGBA8 3D LUT of the slide ICC profile for the shader`.

### Task 3: Deferred scans in `index_frames`, and the wasm exports

**Files:**
- Modify:
  - `src/dicom_io/frame_index.rs`: add `IndexFramesOptions.defer_scan: Option<DeferScan>` with
    `pub struct DeferScan { pub sop_class_uids: Vec<String>, pub min_frames: u32 }`, and the
    `FrameIndexUnsupported::ScanDeferred` variant (string `"scan_deferred"`). Default `None`.
  - `src/dicom_io/frame_index_tests.rs`.
  - `bindings/wasm/src/frames.rs`: `indexFrames` options gain `deferScanIf`.
- Create:
  - `bindings/wasm/src/wsi_js.rs` (+ `mod wsi_js;` in `lib.rs`). It exports `describeWsiHeaders` and `iccLut3d`, and
    its TypeScript custom section holds exactly the `WsiGridLevel`, `WsiOpticalPath` and `WsiPyramid` types from
    "Interfaces for later phases".
  - `viewer/test/wasm-wsi.test.js`.
- Modify: `viewer/test/fixtures.mjs`. Add:
  - `export function wsiSynthFiles(): {path, bytes}[]`, which reads `../../test/files/wsi_synth/*.dcm` and
    `../../test/files/wsi.dcm`;
  - `export function stripBot(bytes): Uint8Array`, which rewrites an encapsulated file's Basic Offset Table item to
    length 0 and removes its value. Locate it with `wasm.indexFrames(...).valueOffset`.

**Interfaces:**
- Consumes: phase 3 `index_frames` and `IndexFramesOptions`; Tasks 1-2.
- Produces: the wasm surface in "Interfaces for later phases".
  - `grid` / `cellOrigins` are `Int32Array`, `gridInput` is `Uint16Array`.
  - Headers parse with `from_reader_deferring` over the given bytes; a header without Pixel Data is fine.
  - `defer_scan` applies only when **all** of these hold:
    - the file's SOP class is in the list;
    - `NumberOfFrames ≥ min_frames`;
    - the EOT and BOT can't give the spans.

    It never applies to native Pixel Data.

- [ ] **Step 1: Failing tests:**
  - Rust `frame_index_tests.rs`:
    - `defer_scan_skips_fragment_scan`: `pyramid_l0_jpeg.dcm` with its BOT emptied in-test, `min_frames` 4, the WSI
      class → `ScanDeferred`, spans `None`, and the reads stay within the header plus one 64 KiB window.
    - `defer_scan_ignored_below_min_frames` (min 100) → spans `Some`.
    - `defer_scan_ignored_with_bot`: the unmodified file with the same options → spans `Some`, `method` "bot", or
      "scan" if pydicom wrote an empty BOT. Assert on whichever `index_frames` reports without `defer_scan`.
  - Node `wasm-wsi.test.js` (vendored wasm):
    - `describeWsiHeaders over header prefixes`: each `wsi_synth` file's `indexFrames(...).header` → the same facts as
      Task 1's `pyramid_three_files` and `sparse_cells` (typed arrays, values spot-checked).
    - `iccLut3d`: the `wsi.dcm` header, item 0 → a `Uint8Array` of length `33**3 * 4`; a `pyramid_l0` header → `null`.
    - `indexFrames deferScanIf`: `stripBot(pyramid_l0)` → `unsupported === "scan_deferred"`, `spans === null`. The
      same call without the option → 12 spans.
- [ ] **Step 2:** `cargo test -p dcmnorm defer_scan`, then
  `bindings/wasm/build.sh && cd viewer && npm run sync-wasm && node --test test/wasm-wsi.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement, mapping errors to `JsError` with the Rust message.
- [ ] **Step 4:** Rebuild and sync, then `cargo test -p dcmnorm` and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(wasm): describeWsiHeaders, iccLut3d, indexFrames deferScanIf`.

### Task 4: Worker ops and the `WsiTileSource` on WasmStudySource

**Files:**
- Modify:
  - `viewer/src/core/decode/decode-worker.js`:
    - ops `wsiDescribe`, `iccLut`;
    - the `header` op passes `msg.deferScanIf` to `indexFrames`. A `scan_deferred` result is a readable `dicom`
      item with `frameIndexFrom: "deferred"` and a `frameIndex` whose `spans` is null. It is not listed unreadable.
  - `viewer/src/core/index/file-index.js`: treat `unsupported === "scan_deferred"` as readable (not
    `fragments_ambiguous`).
  - `viewer/src/core/decode/wasm-source.js`:
    - `capabilities` gain `"wsi"`;
    - `_build` sends `deferScanIf: {sopClassUids: [WSI_SOP_CLASS], minFrames: 64}` on the header op;
    - add `wsiOpen`, `wsiTile`, `wsiIccLut`, `wsiClose`;
    - `stats.wsi = {opened, tiles, indexed, failed}`.
  - `viewer/src/viewer/study-source.js`: document the `WsiTileSource` methods as optional, gated on `can("wsi")`.
- Create: `viewer/src/core/decode/wsi-source.js`, the implementation behind the four methods. `wasm-source.js`
  delegates to it, so the phase-5 rebase of `wasm-source.js` stays small.
- Test: `viewer/test/wsi-source.test.js`

**Interfaces:**
- Consumes:
  - the `frame` op and `FrameResult`; the `header` op and `CachedFrameIndex`;
  - `frameIndexKey` and the source's `frameIndexCache`;
  - instance records `{id, readable, size, lastModified, metadata, frameIndex}` (phase 3 Task 5);
  - the pool's `run(op, msg, {priority}).jobId` and `cancel(jobId)`;
  - wasm from Task 3.
- Produces: `WsiTileSource` exactly as in "Interfaces for later phases", plus
  `export const WSI_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6"` from `wsi-source.js`.
- Behaviour:
  - **`wsiOpen`:**
    - Collect the series' instances whose SOP class is WSI.
    - Run `wsiDescribe` on their `{id, readable, pixelDataOffset}` at priority `"thumbnail"`.
    - Map the pyramid's input indices to instance ids and `sopUids`.
    - For every instance whose index is deferred, run the `header` op on that one item (no `deferScanIf`) from the
      coarsest level to the base level, at
      priority `"prefetch"` (the coarsest at `"interactive"`). Put each complete result in the frame index cache.
    - Resolve once the pyramid is described. Tile requests for a level wait on that level's index promise.
    - The handle is memoized per `${studyUid}|${seriesUid}` until `wsiClose` or `close()`.
  - **`wsiTile`:**
    - Look up the cell. If it is -1, resolve `null` without a job.
    - Otherwise run `frame` with `{file, frameIndex, span, pixel, values: null, output: "pixels", icc: "ignore",
      pixelDataOffset}`.
    - `cancel()` cancels the pool job while it is queued.
    - On `FRAME_SPAN_INVALID`, re-index that instance once (the `header` op with
      `useOffsetTables: false, ignoreCache: true`, which replaces the cache entry) and retry the tile once. A second
      failure rejects.
    - A result with `sampleFormat "rgb8"` (phase 3's legacy route, taken on `unsupported: codestream_mismatch`) is
      expanded to `rgba8` on the page before it resolves. So a `WsiTile` is only ever `rgba8` or `uint16`.
    - A result with `wholeRead: true` must not happen for a slide (every level has spans before its tiles are asked
      for). It is counted into `stats.wholeReads`, and the Review Focus 1 tests assert 0.
  - **`wsiIccLut`:** `iccLut` for the path's `icc` location. It is memoized per handle and optical path; `null` when
    there is none.

- [ ] **Step 1: Failing tests** `wsi-source.test.js` (an in-process pool, the `memEnv` the other source tests use, the
  `wsiSynthFiles` pyramid as `MemFile`s):
  - `open describes the pyramid from headers only`:
    - `wsiOpen` → 3 levels and `baseSopUid` = l0's SOP;
    - a counting readable shows no read past any file's `pixelDataOffset`, except index windows;
    - `stats.wholeReads === 0`.
  - `deferred index`:
    - the files with `stripBot`;
    - the header pass marks l0 and l1 `frameIndexFrom "deferred"` (l2 is native, so it is never deferred);
    - after `wsiOpen`, the single-item `header` op ran for l1 before l0 (op log order);
    - a tile of l0 resolves after its index;
    - a second source over the same files with a shared `memoryBackend` cache → no single-item `header` ops after the header pass.
  - `tile pixels`: `wsiTile(level 0, col 0, row 0)` → `rgba8` 256×256. The base pixel at the blue marker (240, 50)
    is within ±6 of (0, 0, 255).
  - `sparse missing cell is null without a job`: `sparse_native` cell (1,1) → `null`, and the pool ran no job.
  - `cancel while queued`: a 1-worker pool, 5 tile requests, `cancel()` on the last 3 → they reject `CANCELLED`, and
    `pendingCount()` returns to 0.
  - `a span error re-indexes once`: corrupt l0's cached span offset by 2 in the shared cache before opening → the tile
    still resolves, one `header` op ran with `useOffsetTables: false, ignoreCache: true`, and the cache entry was
    replaced.
  - `icc lut`: over `wsi.dcm` → `{size: 33, data.length: 33**3*4}`; over the pyramid → `null`.
  - `a non-WSI study`: `wsiOpen` on the CT series of `makeLocalFixtures` rejects with code `WSI_NOT_A_SLIDE`.
- [ ] **Step 2:** `node --test test/wsi-source.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS, with the other tests unchanged.
- [ ] **Step 5: Commit** `feat(viewer): WsiTileSource on the local source - pyramid from headers, lazy level indexing, tiles by span`.

### Task 5: Study model: a WSI series is a slide, not a stack

**Files:**
- Modify: `viewer/src/viewer/study-store.js`:
  - `classifyInstanceKind` returns `"wsi"` for WSI SOP class instances, except:
    - ImageType value 3 `LABEL` / `OVERVIEW` → `"image"`;
    - `THUMBNAIL` with `NumberOfFrames ≤ 1` → `"image"`.
  - add `getSeriesWsiInstances(seriesInfo)`.
  - `splitIntoVirtualSeries`: a series holding `"wsi"` instances splits into a `"slide"` part ("Slide": every `"wsi"`
    instance) plus one part per remaining image instance, labelled by ImageType value 3 ("Label", "Overview",
    "Thumbnail") or "Image N".
  - `buildSeriesEntry`:
    - `wsiCount` is set;
    - `representative` is the first `"wsi"` instance when there are no `"image"` ones;
    - `stackEligible` and `parallelStack` are false for a slide part.
  - `initializeStudyPrefetchQueue`, `enqueueSingleSeriesPrefetch` and `enqueueSeriesForLosslessPrefetch` skip slide
    parts. They see no image instances already; add an explicit `wsiCount > 0` guard.
  - `loadThumbnail`: `rep.kind === "wsi"` → `DVWsi.thumbnail(this.source, {studyUid, seriesUid})` when
    `this.source.can("wsi")` and `globalThis.DVWsi` exist, else `null` (icon). The result is cached under the existing
    `thumb|<id>` key.
- Modify: `viewer/src/viewer/series-panel.js`:
  - load a thumbnail for `representativeKind === "wsi"`;
  - add a `thumb-wsi-icon` badge ("Whole slide image") beside the others;
  - `_setThumbIcon` gains `"wsi"`;
  - the instance count of a slide part shows the level count.
- Test: `viewer/test/wsi-model.test.js` (CommonJS `require("../src/viewer/study-store")`, as the existing store tests do)

**Interfaces:**
- Consumes: the flat instance metadata (`SOPClassUID`, `ImageType`, `NumberOfFrames`).
- Produces: series entries with `wsiCount` and `virtual.kind === "slide"`; `getSeriesWsiInstances`; instances with
  `kind: "wsi"`. Task 8 (pane routing) and Task 12 use these.

- [ ] **Step 1: Failing tests** `wsi-model.test.js`, with metadata built like the store tests build it, for one series
  of 3 VOLUME levels (NumberOfFrames 12, 4, 4), one LABEL, one OVERVIEW and one single-frame THUMBNAIL:
  - `buildSeriesList` gives 4 entries: Slide (`wsiCount 3`, `imageCount 0`, `stackEligible false`), Label, Overview,
    Thumbnail (`imageCount 1` each).
  - The CT series of the same study is unchanged (deep-equal to a run without the WSI series).
  - `prefetch skips the slide`: `initializeStudyPrefetchQueue` on a StudyStore over a fake source queues no task whose
    SOP is a VOLUME level.
  - `a 25k-frame level is not stack eligible`: one VOLUME instance with NumberOfFrames 25264 → kind `"wsi"`, and no
    `planFrameStackSlabs` call happens (spy).
  - `a WSI SOP class without ImageType` → `"wsi"` (multi-frame) or `"image"` (single frame).
- [ ] **Step 2:** `node --test test/wsi-model.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer): a WSI series is a slide part plus label/overview/thumbnail images, never a stack`.

### Task 6: Tile cache over texture pages (pure)

**Files:**
- Create: `viewer/src/wsi/tile-cache.js`, `viewer/src/wsi/budget.js`, `viewer/test/wsi-tile-cache.test.js`

**Interfaces:**
- Produces:
  ```js
  // budget.js
  export function gpuBudgetBytes({ storage = globalThis.localStorage, deviceMemory = globalThis.navigator?.deviceMemory } = {}) // number (Global Constraints)
  export function layersPerPage(budgetBytes, tileBytes, maxArrayLayers) // Global Constraints formula
  // tile-cache.js
  export function createTileCache({ budgetBytes, maxArrayLayers, pages }) // pages: {alloc(tileW, tileH, layers) -> page, free(page)}
  // cache: get(key) -> slot | null                 slot = {page, layer, tileW, tileH, meta}
  //        reserve(key, tileW, tileH, meta) -> slot | null   (null: no free or evictable layer within budget)
  //        markUsed(keys: Iterable<string>)        // the keys the current frame draws
  //        beginFrame()                            // starts a frame; only keys marked in it are protected
  //        pin(key) / unpin(key)
  //        has(key) / delete(key) / clear() / forEachResident(fn)
  //        stats -> {resident, bytes, evictions, pages}
  ```
- Rules:
  - Slots are per tile size: a page holds only tiles of its `(tileW, tileH)`.
  - A new page is allocated only when `bytes + layers × tileBytes ≤ budget`.
  - Otherwise the least recently used slot of the same tile size is evicted. That slot must not be pinned and must not
    be marked in the current frame.
  - `reserve` returns `null`, never throws, when nothing qualifies.
  - `clear()` frees every page (context loss).

- [ ] **Step 1: Failing tests:**
  - `gpuBudgetBytes`:
    - no storage and deviceMemory 8 → 512 MiB;
    - deviceMemory 4 → 256 MiB;
    - override "10" → 64 MiB (clamped);
    - override "abc" → ignored.
  - `layersPerPage`: (256 MiB, 1 MiB tile, 2048) → 64; (256 MiB, 4 MiB, 2048) → 16; (16 GiB, 256 KiB, 256) → 256.
  - `allocates pages lazily within budget`: a fake `pages` that records allocs; a budget of 4 tiles, 16-layer floor
    → the first `reserve` allocates one page of `min(16, ...)` layers, and no allocation would pass the budget.
  - `LRU eviction`: fill, mark keys A and B used in this frame, reserve a new key → the evicted key is the oldest
    unmarked one.
  - `never evicts in-frame or pinned`: every resident key is marked or pinned → `reserve` returns `null`, and nothing
    is evicted.
  - `full cache refuses, does not throw`.
  - `tile sizes don't share pages`: 256 and 512 tiles → two page families.
  - `clear frees pages`: `free` is called for every page, and `stats.resident` is 0.
- [ ] **Step 2:** `node --test test/wsi-tile-cache.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement. Use a Map in insertion order as the LRU: `get` / `markUsed` re-insert the key.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): tile cache over RGBA8 texture-array pages, LRU within a GPU budget`.

### Task 7: View math and the tile scheduler (pure)

**Files:**
- Create: `viewer/src/wsi/plan.js`, `viewer/src/wsi/scheduler.js`, `viewer/test/wsi-scheduler.test.js`

**Interfaces:**
- Consumes: the `WsiPyramid` shape (Task 3); the `WsiTileSource` (Task 4), used only through `source.wsiTile` /
  `handle`.
- Produces:
  ```js
  // plan.js; view = {cx, cy, scale, width, height}: centre in base px, device px per base px, canvas device px
  export function tileKey(level, op, fp, col, row)  // `${level}:${op}:${fp}:${col}:${row}`
  export function chooseLevel(pyramid, scale)       // the coarsest level with max(scaleX, scaleY) * scale <= 1.1, else 0
  export function visibleRect(view)                 // {x0, y0, x1, y1} base px
  export function levelCells(pyramid, level, rect, { ring = 0 } = {})  // [{col, row}] intersecting rect (+ring), clamped
  export function planTiles(pyramid, view, { opticalPath, focalPlane }) // {target, fallback, wanted: [{key, level, col, row, priority}], drawLevels: number[]}
  export function fitView(pyramid, width, height)   // the whole matrix in the canvas, 4% margin
  export function pinnedLevel(pyramid)             // the coarsest level with <= 64 cells per plane, else null
  // scheduler.js
  export function createScheduler({ source, handle, cache, onTile, concurrency })
  // scheduler: update(plan) | stats -> {inFlight, queued, done, failed, cancelled} | dispose()
  ```
- `planTiles` order:
  1. `pinnedLevel`'s cells, always wanted, `"interactive"`, only while not resident;
  2. the fallback level (`target + 1`, if it exists)'s visible cells, `"interactive"`;
  3. the target's visible cells sorted by distance from the view centre, `"interactive"`;
  4. the target's one-cell ring, `"prefetch"`.
  - Non-aligned levels widen the visible cells by one at the top and left.
  - Cells whose grid value is -1 are left out.
  - `drawLevels` is pinned → fallback → target, coarse first.
- Scheduler:
  - It keeps at most `2 × concurrency` requests outstanding and starts them in `wanted` order.
  - On `update`, every outstanding request whose key is no longer wanted is `cancel()`led (queued ones drop; running
    ones finish and are still cached).
  - Keys already in the cache, or failed in this session, are skipped.
  - A rejected tile (other than `CANCELLED`) is recorded in `failed` and never re-requested by this scheduler.
  - `onTile(key, tile)` is called for each result. The view uploads it.

- [ ] **Step 1: Failing tests** (pyramid objects literal, or from `describeWsiHeaders` over `wsiSynthFiles`):
  - `chooseLevel`: scale 1 → 0; 0.5 → 1; 0.3 → 1; 0.25 → 2; 0.01 → 2.
  - `fitView`: 1000×750 into 800×600 → scale 0.768 and centre (500, 375).
  - `planTiles centre-out`: at scale 1, centred at (500, 375) in a 300×300 canvas, `wanted` is level 2 (pinned) cells,
    then level 1, then level 0 cells, the first of which is the one holding (500, 375).
  - `sparse gaps are not requested`: `sparse_native` at scale 1 over the whole matrix → no key for cells (1,1), (4,0)
    or (2,2).
  - `zoom storm keeps the queue bounded and cancels`:
    - a fake source whose tiles resolve only when the test releases them, concurrency 4;
    - 30 `update`s stepping the scale from 0.01 to 2 across a fake 6-level pyramid;
    - outstanding never exceeds 8;
    - after the last update, every outstanding key is in the final plan;
    - `stats.cancelled > 0`.
  - `failed tiles are not retried`: a source rejecting one key → after 3 updates, `wsiTile` was called once for it,
    and `stats.failed === 1`.
  - `cached keys are skipped`.
- [ ] **Step 2:** `node --test test/wsi-scheduler.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): level choice, centre-out tile plan with fallback and prefetch ring, bounded scheduler`.

### Task 8: WebGL2 renderer, `WsiView` core, and the slide in a pane

**Files:**
- Create:
  - `viewer/src/wsi/renderer.js`;
  - `viewer/src/wsi/wsi-view.js`;
  - `viewer/src/wsi/thumbnail.js`;
  - `viewer/src/wsi/index.js` (module bridge → `globalThis.DVWsi`);
  - `viewer/test/ui/wsi.spec.js`;
  - `viewer/test/ui/helpers.js`: move `openLocal`, the fixture-folder writer and `expectOnlySelf` out of
    `local-viewer.spec.js` unchanged, and require them back from there.
- Modify:
  - `viewer/app/index.html`: `<script type="module" src="../src/wsi/index.js">` after `wasm-source.js`, and the WSI
    pane markup in the `viewport-pane-template`: a `.viewer-wsi` container, hidden by default.
  - `viewer/app/css/local.css`: `.viewer-wsi` fills the viewport area; the canvas covers it.
  - `viewer/src/viewer/viewport-controller.js`:
    - `_selectSeriesIndex` checks `getSeriesWsiInstances(...).length > 0` **first** and calls
      `renderWsiSeries()`. It mounts `DVWsi.createView` in `.viewer-wsi` and hides the 2D canvas, the SR and the PDF.
    - `clearViewport` and `destroy` call `this._wsiView.destroy()`.
    - Add `isWsi()`.
    - HUD title: series description + "Slide".
  - `viewer/scripts/closure.mjs`, if it doesn't already follow module imports: `src/wsi/*` is in the page closure.
  - `viewer/test/closure.test.js`: assert `src/wsi/renderer.js` is in the closure.

**Interfaces:**
- Consumes: Tasks 4-7. The view state is `{cx, cy, scale}` with `scale` in **CSS** px per base px; the renderer
  multiplies by `devicePixelRatio`.
- Produces:
  ```js
  // renderer.js
  export function createRenderer(canvas, { budgetBytes }) // -> renderer
  // renderer: cache (a Task 6 tile cache over GL pages) | upload(slot, tile) | draw(frame) | setIcc(lut | null)
  //           | resize(cssW, cssH, dpr) | readPixel(x, y) -> [r,g,b,a] (device px, after a draw) | lost: boolean | dispose()
  // frame = {view, pyramid, drawLevels, opticalPath, focalPlane, background: [r,g,b], paneColor: [r,g,b]}
  ```
  - `DVWsi.createView` and `DVWsi.thumbnail` as in "Interfaces for later phases"; `WsiView.debug`.
- Renderer:
  - **Shader inputs:** a unit quad as a `TRIANGLE_STRIP`. Instanced attributes: `aRect` (x0, y0, x1, y1 in base px),
    `aUv` (u0, v0, u1, v1) and `aLayer`. Uniform `uView`, a mat3 from base px to clip space.
  - **Draw order per frame:**
    1. Clear to `paneColor`.
    2. Draw the matrix rectangle in `background` (white, 255/255/255).
    3. For each level in `drawLevels` (coarse first), for each page, one instanced draw of that level's resident cells
       in the visible rect. Mark them used.
  - **Clipping:** an edge tile's quad and UV are clipped to the matrix: `u1 = min(tileW, totalCols - originX) / tileW`.
  - **Filtering:** `LINEAR` and `CLAMP_TO_EDGE`.
  - **Uploads:**
    - `texSubImage3D(TEXTURE_2D_ARRAY, 0, 0, 0, layer, w, h, 1, RGBA, UNSIGNED_BYTE, data)` with `UNPACK_ALIGNMENT` 1.
    - `uint16` grey tiles are mapped to RGBA8 first (Global Constraints).
    - Uploads beyond 8 ms of work in one animation frame wait for the next frame.
  - **Context loss:** `webglcontextlost` → `preventDefault`, `lost = true`, `cache.clear()`. `webglcontextrestored` →
    rebuild programs and buffers, then the view re-plans.
- `WsiView` core:
  - `createView` awaits `source.wsiOpen`.
  - It starts at `fitView`, then runs one `requestAnimationFrame` loop that draws only when something changed: the
    view, an uploaded tile, or a resize (a `ResizeObserver` on the container).
  - `scheduler.update(planTiles(...))` runs on every view change.
  - `debug.idle()` resolves when the scheduler has nothing outstanding and no uploads are waiting.
  - `debug.pixelAt(baseX, baseY)` draws, then reads the device pixel where that base point lands.
- `thumbnail.js`: the pinned level (or the coarsest level when it has ≤ 16 cells) is drawn into a 2D canvas of at most
  `maxDim`, from `wsiTile` at priority `"thumbnail"`, then `toDataURL("image/jpeg", 0.85)`. Otherwise `null`.

- [ ] **Step 1: Failing specs** `test/ui/wsi.spec.js`. Write `wsiSynthFiles` plus a LABEL copy of `pyramid_l2` (made in
  the test helper with `wasm.datasetWrite`) into a tmp folder, and open it with `openLocal`:
  - `a slide opens in a pane`:
    - the series panel shows Slide (with the `thumb-wsi-icon` and an `<img>` thumbnail) and Label;
    - click Slide → `.viewer-wsi canvas` is visible and `.viewer-canvas` is hidden;
    - `await view.debug.idle()`, where `view` comes from `window.__dvGrid.activeController._wsiView`. Add the
      `__dvGrid` debug handle if absent, as `__dvSource` is.
  - `pixels land where the slide says`. At `setView({cx: 500, cy: 375, scale: 1})` then `idle()`, `pixelAt`:
    - (250, 60) blue ±12;
    - (510, 510) red ±12;
    - (930, 700) green ±12;
    - (5, 5) near glass (238, 234, 242) ±12.
    - At `scale: 0.25` (level 2 drawn), the same points within ±24.
  - `sparse gaps and edges`. Open `sparse_native.dcm` alone:
    - at scale 1, `pixelAt` the centre of cell (1,1) → (255, 255, 255) ±2;
    - the matrix bottom-right corner (519, 329) is not magenta (|r-255| + |g| + |b-255| > 60);
    - a point outside the matrix (530, 100) is the pane colour.
  - `fit view decodes only visible tiles`: after fit and `idle()`:
    - `__dvSource.stats.routes` total ≤ the level-2 + level-1 cell counts plus the ring (from `planTiles`);
    - `stats.wholeReads === 0`;
    - no `imageStackTexture` request (`logSourceRequests`).
  - `the label is an ordinary image`: click Label → `.viewer-canvas` visible, no `.viewer-wsi`.
  - `context loss recovers`:
    - `WEBGL_lose_context.loseContext()`, then `restoreContext()`;
    - after `idle()`, the blue marker pixel matches again;
    - no console error (the fixture checks this).
- [ ] **Step 2:** `npx playwright test test/ui/wsi.spec.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`, then the built-site run
  (`node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui`). Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): WebGL2 tile renderer over texture-array pages; a slide opens in a pane`.

### Task 9: Interaction and chrome: pan, zoom, pinch, keys, minimap, scale bar, selectors, presets

**Files:**
- Create: `viewer/src/wsi/interaction.js`, `viewer/src/wsi/chrome.js`, `viewer/src/wsi/magnification.js`,
  `viewer/test/wsi-magnification.test.js`
- Modify:
  - `viewer/src/wsi/wsi-view.js` (wire them in);
  - `viewer/app/index.html` (the `.viewer-wsi` chrome markup: minimap, scale bar, magnification menu, OP/FP selectors);
  - `viewer/app/css/local.css`.
- Modify `viewer/src/viewer/viewport-grid.js`:
  - In `_wireKeyboardShortcuts`, when `activeController.isWsi()`, keys go first to `activeController._wsiView.handleKey(event)`.
  - `setPaneLinkGroup` and `linkPanesBy` skip WSI controllers.
- Modify `viewer/src/viewer/viewport-controller.js`:
  - `setViewerToolMode` in a WSI pane maps `scroll` / `pan` / `zoom` → `pan`, and `length` / `rect` / `freehand`
    (Task 11) to the view. Other modes are ignored.
  - `paintToolbar` disables the W/L, invert, rotate, flip, cine, MPR, 3D, fusion and link buttons while the active pane
    is WSI.
- Modify:
  - `viewer/src/viewer/viewport-context-menu.js`: a WSI pane's menu holds Fit, 1:1, the magnification presets, and the
    optical path / focal plane choices. It has no MPR, link or fusion entries.
  - `viewer/src/viewer/fusion.js`: `PaneFusion.attachDropZone` refuses a slide part as base or overlay.
- Test: `viewer/test/ui/wsi.spec.js` (more cases)

**Interfaces:**
- Consumes: `WsiView.setView`, `getView`, `fit`; `pyramid.pixelSpacingMm`, `opticalPaths`, `focalPlanes`.
- Produces:
  ```js
  // magnification.js
  export const PRESETS = [2.5, 5, 10, 20, 40];                 // "N×" = 10/N µm per CSS px
  export function scaleForMagnification(mag, pixelSpacingMm)   // CSS px per base px = (pixelSpacingMm[1] * 1000) / (10 / mag)
  export function magnificationOf(scale, pixelSpacingMm)       // inverse; null without spacing
  export function scaleBar(scale, pixelSpacingMm, { targetCssPx = 120 }) // {cssPx, label}: 1/2/5 × 10^k µm, "500 µm", "1 mm"
  ```
- Behaviour:
  - **Pointer and wheel:**
    - left drag pans in pan mode (any tool: middle drag or space-drag);
    - wheel zooms ×1.2 per notch around the cursor (`deltaMode` normalised);
    - `ctrlKey` wheel (trackpad pinch in Chromium) zooms by `exp(-deltaY / 100)`;
    - two-pointer pinch zooms around the midpoint;
    - the scale is clamped to [fit / 4, 8 × 1:1].
  - **Keys:**
    - arrows pan 1/8 of the view;
    - `+` / `=` and `-` zoom ×1.25;
    - `0` or Home fits;
    - `1` gives 1:1, one base pixel per device pixel (`scale = 1 / devicePixelRatio`);
    - PageUp / PageDown step the focal plane;
    - `handleKey` returns true when it used the key.
  - **Presets:** Fit, 1:1, and the `PRESETS` shown only when `pixelSpacingMm` exists.
  - **HUD:** the current magnification ("20.0×", or "1:4" without spacing), the level index, and "N tiles failed" when
    `stats.failed > 0`.
  - **Minimap:**
    - a 200 CSS px wide 2D canvas from `DVWsi.thumbnail`'s pixels, top right;
    - a rectangle shows the view;
    - click or drag on it centres the view there;
    - hidden when the whole matrix is in view.
  - **Scale bar:** bottom left, from `scaleBar`; hidden without spacing.
  - **Selectors:**
    - an optical path `<select>` (descriptions or identifiers) when there is more than 1 path;
    - a focal plane `<select>` when there is more than 1 plane;
    - a change re-plans and swaps the ICC LUT (Task 10).

- [ ] **Step 1: Failing tests:**
  - `wsi-magnification.test.js`:
    - `scaleForMagnification(40, [0.00025, 0.00025])` is 1;
    - `magnificationOf(0.5, [0.0005, 0.0005])` is 10;
    - `scaleBar(1, [0.0005, 0.0005])` → label "50 µm", cssPx 100;
    - `scaleBar(0.01, ...)` → label in mm;
    - no spacing → null.
  - `wsi.spec.js`:
    - `wheel zooms around the cursor`: the base point under the mouse before a wheel step is within 1 base px of the
      one under it after.
    - `drag pans`: a 100 CSS px drag at scale 1 moves `cx` by 100.
    - `keys`: `1` gives scale `1/dpr`, `0` fits, ArrowRight increases `cx`.
    - `minimap click centres`: a click at the minimap's centre gives `cx, cy` within 2% of the matrix centre.
    - `focal planes`: open `full_mono_2planes.dcm`, choose plane 2 → `pixelAt(10, 10)` is `255 - ((10 + 30) mod 251)`
      ±2 in every channel.
    - `tools that don't apply are off`: with the WSI pane active, `#btn-tool-window` (and the MPR / link buttons by
      id) are disabled; the context menu has no "MPR" or "Link" entry.
- [ ] **Step 2:** Run the two test files. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): pan/zoom/pinch/keys, minimap, scale bar, magnification presets, optical path and focal plane`.

### Task 10: ICC colour in the shader

**Files:**
- Modify:
  - `viewer/src/wsi/renderer.js`: a `TEXTURE_3D` RGBA8 LUT (`LINEAR`, `CLAMP_TO_EDGE`), `setIcc`, and the fragment
    step;
  - `viewer/src/wsi/wsi-view.js`: load `source.wsiIccLut(handle, opticalPath)` on open and on an optical path change;
    HUD "ICC" when applied;
  - `viewer/app/index.html` and `viewer/src/wsi/chrome.js`: an "ICC colour" toggle in the WSI context menu, on by
    default.
- Test: `viewer/test/ui/wsi.spec.js`

**Interfaces:**
- Consumes: `wsiIccLut` (Task 4).
- Produces: `renderer.setIcc({size, data} | null)`. The fragment shader, when a LUT is set, computes
  `c.rgb = texture(uLut, c.rgb * ((N - 1.0) / N) + 0.5 / N).rgb`.

- [ ] **Step 1: Failing spec** `icc colour matches the CPU render`:
  - open `test/files/wsi.dcm`;
  - at `setView({cx: 1800, cy: 680, scale: 1})`, after `idle()`, sample a 5×5 grid of base points 40 px apart
    around the centre with `pixelAt`;
  - compare each with the same base pixel of `renderWsi([bytes], {format: "raw", region: {x: 1800 - 100, y: 680 - 100,
    width: 200, height: 200}, level: 0, applyIccProfile: true})` from the vendored wasm in the page;
  - every channel within ±4;
  - with ICC toggled off, the same points equal `applyIccProfile: false` within ±3;
  - an optical path without a profile (the pyramid fixtures) → the HUD has no "ICC" badge.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): ICC profile applied in the fragment shader through a 3D LUT`.

### Task 11: Length and area tools on the slide

**Files:**
- Create: `viewer/src/wsi/tools.js`, `viewer/test/wsi-tools.test.js`
- Modify:
  - `viewer/src/wsi/wsi-view.js`: an SVG overlay above the canvas; `setTool`; `focusRecord`.
  - `viewer/src/viewer/measurements.js`: `describe` / `formatLength` / `formatArea` use µm and µm² when `record.wsi`
    is set and the value is below 1 mm or 0.01 mm². Records without `wsi` are unchanged.
  - `viewer/src/viewer/measurement-save.js`:
    - `toRequestMeasurement` adds `units: "MATRIX"` for `record.wsi`, with no `frame` or `frameCount`, and
      `image.rows` / `image.columns` from `TotalPixelMatrixRows` / `Columns`;
    - `imageRecord` sets `record.wsi = {units: "MATRIX"}` when `m.units === "MATRIX"`.
  - `viewer/src/viewer/viewport-controller.js`: `applyViewState(ref)` in a WSI pane → `_wsiView.focusRecord` of the
    record matching `ref.sopUid`, then `ref.view.wsi`.
  - `viewer/src/viewer/findings-panel.js`: `openMeasurement` for a `record.wsi` → activate the slide part
    (`virtual.kind === "slide"`) of the record's series, then `focusRecord(id)`.
  - `viewer/app/index.html`: WSI tool buttons ("Length", "Area: rectangle", "Area: freehand") in the WSI chrome. The
    global M / X / F hotkeys select them in a WSI pane through `handleKey`.
- Test: `viewer/test/wsi-tools.test.js`, `viewer/test/ui/wsi.spec.js`

**Interfaces:**
- Consumes: `studyStore.getMeasurementStore()` (`add`, `remove`, `list`, `on`); `DVMeasurements.computeValues`,
  `describe`, `STYLE`; `handle.baseSopUid`; `pyramid.pixelSpacingMm`.
- Produces:
  ```js
  // tools.js (pure parts tested in node)
  export function wsiRecord({ type, points, handle, seriesInfo, view, opticalPath, focalPlane }) // the record shape in "Interfaces for later phases"
  export function wsiCalibration(pixelSpacingMm) // {calibrated: true, rowMm, colMm, source: "PixelSpacing"} | {calibrated: false, colMm: 1, rowMm: 1, source: "none"}
  export function recordsForSlide(store, studyUid, handle) // the records whose sopUid is one of handle.sopUids
  ```
- Behaviour:
  - **Creating:**
    - Length: press, drag, release, or two clicks.
    - Rect: drag.
    - Freehand: drag a path, at most `FREEHAND_MAX_POINTS` (500), decimated by distance.
    - Points are converted from screen to base px through the current view.
  - **Selecting and deleting:** a click on a shape selects it. Delete / Backspace removes your own selected record. A
    `readOnly` record can't be removed (the store record says so).
  - **Drawing:** in screen space on every view change, with `STYLE`. Labels come from `describe(record).lines`.
  - **Records:** they go into the session's measurement store, so the findings panel lists them and the save hook (and
    phase 5) see them.
  - **Not in v1:** handle editing (move a point) and ROI statistics (colour slides have none).

- [ ] **Step 1: Failing tests:**
  - `wsi-tools.test.js`:
    - `wsiRecord length`: points `[[0, 0], [2000, 0]]` at spacing 0.0005 mm → `computeValues` value 1 mm;
      `describe(...).short` is "1.0 mm".
    - The same at 200 px → "100 µm".
    - A rect 100×100 px → "2500 µm²".
    - `toRequestMeasurement(record, md)` has `units: "MATRIX"`, no `frame`, and `image.columns === 1000` for
      TotalPixelMatrixColumns 1000.
    - `imageRecord` of that output sets `record.wsi.units === "MATRIX"`, and the points round-trip.
    - A non-WSI CT length of 0.5 mm still reads "0.5 mm".
  - `wsi.spec.js` `measure a length and find it in Findings`:
    - choose Length;
    - drag from the screen point of base (232, 40) to that of (280, 40) at scale 1;
    - the overlay label reads "24.0 µm" (48 px × 0.5 µm);
    - the Findings tab lists it;
    - pan away, click it in Findings → the view centres on it within 2 base px;
    - Delete removes it.
- [ ] **Step 2:** Run both. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): length and area tools in µm/mm, kept with the session's measurements`.

### Task 12: Save WSI measurements as GSPS (phase 5 integration; conditional)

**Precondition:** run only when phase 5 is on the branch:
`test -f viewer/src/viewer/study-save.js && grep -q "planMeasurementGsps" viewer/src/core/objects/gsps.js`.
- If the check fails, the implementer reports "SKIPPED: phase 5 not merged" and changes nothing.
- The controller re-runs this task after phase 5 merges. WSI records still work as session measurements and drafts
  without it.

**Files:**
- Modify:
  - `viewer/src/core/objects/gsps.js`:
    - for a measurement with `units === "MATRIX"`, skip the `colour_image` skip reason;
    - write `GraphicAnnotationUnits` `"MATRIX"`, with no `ReferencedFrameNumber`;
    - the displayed area is `TotalPixelMatrixColumns` × `Rows` (from `m.image`);
    - the GSPS references the base level instance.
  - `viewer/src/viewer/study-store.js`, PR series whose referenced images are all `"wsi"` instances:
    - `resolveThumbnailReferenceForSeries` returns a `{wsi: {studyUid, seriesUid}}` ref;
    - `loadThumbnail` then uses `DVWsi.thumbnail`;
    - `_selectSeriesIndex` on such a PR opens the referenced slide part instead of the PR renderer. The records show
      through the measurement store.
  - `viewer/src/viewer/measurement-save.js` `recordsFromMetadata`: MATRIX-unit records hydrate with `record.wsi`
    (through `imageRecord`, Task 11).
- Test: `viewer/test/objects-gsps.test.js` (one case added), `viewer/test/ui/write-path.spec.js` (one case added)

**Interfaces:**
- Consumes: phase 5's `planMeasurementGsps`, `DVStudySave`, `source.addObjects`, `reloadStudyMetadata`; Task 11's
  records.
- Produces: no new names.

- [ ] **Step 1: Failing tests:**
  - `objects-gsps.test.js` `wsi length on the base level`:
    - a MATRIX length record on `pyramid_l0`'s SOP → one GSPS;
    - `readJson` shows `GraphicAnnotationUnits` "MATRIX", a POLYLINE with the record's points, no
      `ReferencedFrameNumber`, and the referenced SOP = l0;
    - `skipped` is empty.
  - `write-path.spec.js` `a slide measurement saves and re-opens`:
    - OPFS folder with the pyramid;
    - draw a length on the slide → Save → a `dcmnorm-viewer/<series>/<sop>.dcm` exists;
    - reload and reopen → the Findings tab lists the length as own, and opening it centres the slide on it;
    - the PR thumbnail is an image, not the icon.
- [ ] **Step 2:** Run both. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer wsi): slide measurements saved as GSPS in total-pixel-matrix units`.

### Task 13: Bench stages and gates for the WSI view

**Files:**
- Modify: `viewer/bench/run.mjs`, `viewer/bench/main.js`, `viewer/bench/index.html`, `viewer/bench/README.md`,
  `viewer/bench/gates.mjs` (phase 3's).
  - New argument `--wsi-dir <dir>` (repeatable). A dataset is the directory's `*.dcm` files and is named after the
    directory.
  - `--smoke` adds `test/files/wsi_synth` (the three `pyramid_*` files) as a WSI dataset.

**Interfaces:**
- Consumes: `createWasmSource({provider})` (phase 3), `wsiOpen`, `DVWsi.createView` and `debug` (Tasks 4 and 8), the
  bench page that serves `viewer/` as root (phase 3 Task 10).
- Produces: per WSI dataset, `wsi_view_cold` and `wsi_view_warm`. Each is
  `{openMs, firstMs, fullMs, zoomFullMs, panFrame: {p50, p95}, tiles, routes}`:
  - `openMs`: `wsiOpen` resolved, including deferred coarse-level indexing.
  - `firstMs`: from `createView` (pyramid already open) to the first draw holding any tile.
  - `fullMs`: to `idle()` at fit in a 1920×1080 CSS canvas, dpr 1.
  - `zoomFullMs`: `setView` to 1:1 at the centre, then to `idle()`.
  - `panFrame`: 60 programmatic pans of 64 CSS px, one per animation frame, at 1:1. Each frame's draw time is measured
    with `EXT_disjoint_timer_query_webgl2` when available, else CPU time around `draw` + `gl.finish()`.
  - Cold evicts the page cache as the existing cold stages do, and clears the frame-index cache. Warm runs after cold
    in the same page.
- Gates added to `gates.mjs`:

  | Id | Dataset | Measure | Gate | §3 basis |
  |---|---|---|---|---|
  | W1 | 3DHISTECH-2 | `wsi_view_warm.firstMs` | ≤ 100 ms | first tile 17 ms; "first image under ~100 ms" (§2) |
  | W2 | 3DHISTECH-2 | `wsi_view_warm.fullMs` | ≤ 250 ms | 60 × 512 px tiles ~60 ms |
  | W3 | 3DHISTECH-1 | `wsi_view_warm.zoomFullMs` | ≤ 400 ms | 60 × 1024 px tiles ~145 ms |
  | W4 | each slide | `wsi_view_warm.panFrame.p95` | ≤ 16.7 ms | 60 fps pan (§4 "GPU vs CPU") |
  | W5 | CMU-1 JP2K | `wsi_view_warm.fullMs` | ≤ 600 ms | 60 J2K tiles ~157 ms |
  | R2 | each slide | `wsi_view_cold.openMs`, `.firstMs` | recorded, no gate | index 0.75 s, header 430 ms |

- [ ] **Step 1: Failing check:** `node bench/run.mjs --smoke`. Expected: FAIL (`wsi_view_cold` / `wsi_view_warm` keys
  missing for `wsi_synth`).
- [ ] **Step 2:** Implement the stages, the gate rows and the smoke keys.
- [ ] **Step 3:** Run `node bench/run.mjs --smoke` → `smoke ok`. Then run `node bench/gates.mjs bench/out/smoke.json`
  → W1-W5 `MISSING`, exit 0.
- [ ] **Step 4:** `npm test`. Expected: PASS, unchanged.
- [ ] **Step 5: Commit** `feat(viewer bench): WSI view stages (open, first, full, zoom, pan frame) and gates W1-W5`.

### Task 14: Recorded laptop run; docs and spec deltas

**Files:**
- Create: `viewer/bench/results/<date>-phase4.json`, `viewer/bench/results/<date>-phase4-gates.txt`
- Modify:
  - `viewer/bench/README.md`: a "Phase 4 results" table (gate, §3 basis, measured, PASS/FAIL).
  - `docs/viewer.md`, a "Whole slide images" section:
    - what opens (TILED_FULL/SPARSE, JPEG via the browser, J2K/HTJ2K via wasm, split pyramids, optical paths, focal
      planes, ICC);
    - the controls and tools;
    - `dv-wsi-gpu-mb`;
    - the `WsiTileSource` methods a host source can implement;
    - the limits: no annotation handle editing; monochrome shown with a fixed slide-wide map; same-size instances
      merge only across optical paths.
  - `viewer/README.md`: one feature line.
  - `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`, spec deltas as accepted by the controller:
    - §7.3: the signature returns `WsiPyramid` (with `grid` per level and `gridInput` for merged instances).
    - §7.1: `indexFrames` gains `deferScanIf`.
    - §8 Tools v1: "length, rectangle and freehand area; saved as GSPS on the base level with GraphicAnnotationUnits
      MATRIX".
    - §8 Rendering: the budget rule from Global Constraints.
    - §13: the W1-W5 gates. W1 is measured from the click with the pyramid already open in the background.

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1:** On the reference laptop:
  - `bindings/wasm/build.sh && cd viewer && npm run sync-wasm`;
  - `BENCH_DATA` with `slides/` (from `bench/fetch-slides.sh`, or symlink
    `/tmp/claude-1000/s/730229006454/scratchpad/dl/*` into `$BENCH_DATA/slides/`);
  - `node bench/run.mjs bench/results/<date>-phase4.json --wsi-dir $BENCH_DATA/slides/3DHISTECH-1 --wsi-dir $BENCH_DATA/slides/3DHISTECH-2 --wsi-dir $BENCH_DATA/slides/CMU-1-JP2K-RCT-v2`.
  - Expected: written, and no stage has `error`.
- [ ] **Step 2:** `node bench/gates.mjs bench/results/<date>-phase4.json | tee bench/results/<date>-phase4-gates.txt`.
  - Expected: W1-W5 PASS.
  - A FAIL is recorded in the README table with its numbers and reported to the owner. It does not block the phase,
    as phase 3 handled G1/G2.
- [ ] **Step 3:** Manual check on the laptop with each real slide:
  - open → thumbnail → fit → zoom to 40× → fling-pan across the slide;
  - no holes after the fallback level lands, and no console errors;
  - record "checked" lines in the README table.
- [ ] **Step 4:** Docs as listed. Final green check:
  - `cargo fmt --all --check`, clippy (Global Constraints), `cargo test -p dcmnorm`;
  - `cd viewer && npm test && npm run test:ui`;
  - the built-site UI run;
  - `node bench/run.mjs --smoke`.
  - Expected: all PASS.
- [ ] **Step 5: Commit** `docs(viewer): WSI view - phase 4 benchmark results, host API, limits; spec deltas`.

---

## Decisions made by the planner

1. **A new `describe_wsi_grid` beside `describe_wsi`.** It doesn't extend it. The existing CLI and `renderWsi` keep
   their dedup rule (the first same-size instance wins). The grid merges same-size instances only when they differ by
   optical path, which is the usual layout of multi-channel slides. Anything else that collides goes to `ignored`.
   Focal planes are per-input indices: no z matching across instances in v1.
2. **The grid stores one frame per cell, and unaligned sparse tiles keep their true origin** (`cellOrigins`). The
   renderer draws each tile as its own quad, so overlaps and odd origins draw correctly. The scheduler widens the
   visible cells by one at the top and left for unaligned levels.
3. **The WSI fragment scan is deferred** (`indexFrames deferScanIf`, WSI SOP class, ≥ 64 frames). Without it,
   3DHISTECH-2's 0.75 s no-BOT scan would hold up the study list. The pyramid is described, and coarse levels indexed
   first, when the series' thumbnail is requested. The base level indexes in the background and goes into phase 3's
   IndexedDB cache.
4. **`describeWsiHeaders` re-reads headers in a worker** (`wsiDescribe`) rather than caching parsed headers. Phase 3
   stores no header bytes (privacy). The 25k-item header re-parse (about 430 ms) runs when the thumbnail is
   requested, not at the click. So **W1 is measured from the click with the pyramid already open**, and the open is
   recorded as R2.
5. **Tiles reuse phase 3's `frame` op unchanged** (`icc: "ignore"`, `output: "pixels"`), so `ImageDecoder` routing,
   fallbacks and `jpegColourSafe` come for free. The only new worker ops are header-level: `wsiDescribe` and `iccLut`.
   Indexing a deferred level and re-indexing after `FRAME_SPAN_INVALID` reuse phase 3's `header` op (single item,
   `useOffsetTables` / `ignoreCache`).
6. **`WsiTileSource` is a set of optional methods on the source, gated by `can("wsi")`.** It is not a new
   `studies.*` action. Tile requests need cancellation and binary results, and this keeps the WSI view reusable by
   SafeBridge with its own source. The implementation lives in `wsi-source.js`, to keep phase 5's `wasm-source.js`
   rebase small.
7. **RGBA8 uploads only.** Phase 3's colour output is RGBA8. A WebGL2 `RGBA8` texture can't take RGB data, and
   repacking costs more than the 0.2 ms the §3 RGB upload saves.
8. **The GPU budget** has no API to read GPU memory. It defaults from `navigator.deviceMemory` (256 / 512 MiB), with a
   `dv-wsi-gpu-mb` override. Pages are allocated lazily, and layers per page follow the formula in Global Constraints
   (≤ 2048, per §8).
9. **The fallback level is requested first, then the target level centre-out.** One coarser level costs about a
   quarter as many tiles and covers the view fast. That is how this plan reads §8's "after one coarser level as a
   fallback". A small coarse level (≤ 64 cells) is pinned, so the slide never shows holes.
10. **Pyramid levels are kind `"wsi"`, not `"image"`.** Every existing image path (stack, prefetch, MPR, fusion,
    thumbnail-by-frame) then skips them without per-path checks. LABEL, OVERVIEW and single-frame THUMBNAIL stay
    `"image"` and open in the ordinary 2D viewer as their own series-panel parts (§8 "show in the series panel").
11. **Monochrome slides** use a fixed slide-wide linear map (`wsi.rs`'s rule without a window). Window/level for
    fluorescence is later work.
12. **Tools v1: length, rectangle area and freehand area.** Records are stored in base-level matrix pixels on the base
    level's SOP (§8 "saved as GSPS on the base level"), with `units: "MATRIX"`. GSPS `GraphicAnnotationUnits` `MATRIX`
    is DICOM's unit for total-pixel-matrix coordinates. The SOP class stays GSPS per §8 and §12, even though the image
    is colour. Handle editing and ROI statistics are not in v1. SafeBridge's reader ignores the extra `units` field.
13. **µm formatting applies only to WSI records**, so radiology lengths keep their mm / cm labels.
14. **Phase 5 integration is a separate, conditional task (12),** detected by the presence of `study-save.js` and
    `planMeasurementGsps`. Until it runs, WSI measurements live in the session and its drafts like any other record.

## Interfaces other phases depend on

- `describeWsiHeaders`, `iccLut3d`, `indexFrames({deferScanIf})` (wasm).
- The `WsiTileSource` methods and `can("wsi")`; worker ops `wsiDescribe`, `iccLut`; `header` `deferScanIf`.
- `DVWsi.createView`, `DVWsi.thumbnail`, `DVWsi.SOP_CLASS`. Phase 6's Playground "Open in dcmnorm Viewer" relies on a
  WSI opening here, now that the Playground drops its WSI renderer.
- Kind `"wsi"` instances and slide parts (`virtual.kind === "slide"`, `wsiCount`) in `buildSeriesList`.
- WSI measurement records (`record.wsi`, `units: "MATRIX"`), consumed by phase 5's GSPS builder (Task 12).

## Open risks

- **Phase 3 overlap:** Tasks 3-4 touch `frame_index.rs`, `frames.rs`, the `header` op and `file-index.js`, all phase 3
  code. Phase 3 lands first on this branch, so these are additions on top of it. If phase 3's final names differ from
  its plan, Task 3/4's implementer follows the code and notes the difference.
- **Phase 5 overlap:** both phases touch `wasm-source.js` (`addObjects` vs `wsi*`, kept mostly in `wsi-source.js`),
  `measurement-save.js` and `study-store.js`. Whichever lands second rebases.
- **Headless Chromium WebGL** (SwiftShader) is slow but supports `TEXTURE_2D_ARRAY` / `TEXTURE_3D`. The pixel specs
  use small fixtures. Timing gates run only on the laptop.
- **W1 at ≤ 100 ms** assumes the pyramid was opened in the background. A user who clicks the slide before its
  thumbnail is ready waits for the open (R2) as well.
