# dcmnorm Viewer, phase 3: wasm frame APIs — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Frames are located with `indexFrames` and decoded with `FrameDecoder` (or the browser's JPEG decoder), straight
into raw buffers. The decode worker reads only the frame bytes it needs from any file size, and frame indexes are
cached in IndexedDB. Benchmarks are recorded against spec §3 and §13.

**Architecture:**
- **Rust (`dcmnorm` crate):**
  - `frame_index.rs` scans a Part 10 source with windowed reads and returns per-frame byte spans, pixel facts and
    per-frame grey values.
  - `frame_decoder.rs` decodes one span into stored u16/i16 or RGBA8, with no f64/f32 path and no gzip.
- **wasm (`bindings/wasm/src/frames.rs`):** exposes both as `indexFrames`, `FrameDecoder` and `singleFrameObject`.
- **Viewer (page):**
  - The page holds every file's frame index.
  - It sends a decode worker one span per job (no file affinity, no whole-file reads) and builds `TextureMeta` from the
    raw result.
- **Viewer (worker):** it routes 8-bit JPEG to `ImageDecoder` and everything else to `FrameDecoder`. The old texture
  export stays only as the "legacy" route, which reads just the one frame, for pixel kinds `FrameDecoder` does not cover.

**Tech Stack:** Rust 2021 (workspace 0.26.0), wasm-bindgen, `j2k` 0.15 (J2K/HTJ2K), `dcmnorm-jpegls`, `dcmnorm-jpeg`,
plain ES modules + module workers, WebCodecs `ImageDecoder`, IndexedDB, Node 22 `node --test`, `@playwright/test` 1.64.1.

**Spec:** `docs/superpowers/specs/2026-12-11-browser-viewer-design.md`: §3 (measurements), §4 (reading in place, the
IndexedDB cache), §5.1 (`WorkerReadable`), §5.2 (decode path), §7.1, §7.2 and §7.6 (wasm additions), §11 phase 3, §13
(performance gates). The phase 1-2 plan (`2026-12-12-viewer-phase1-2-scaffold-and-port.md`) is the format reference.

## Global Constraints

- Every crate and the viewer stay at the workspace version (`0.26.0`). The viewer's vendored wasm is `bindings/wasm/build.sh`
  output, copied by `npm run sync-wasm`. Rust changes must pass `cargo fmt --all --check` and
  `cargo clippy --release --locked --workspace --all-targets --exclude dcmnorm-node --exclude dcmnorm-python --exclude dcmnorm-java -- -D warnings`.
- **Privacy:**
  - No request leaves the page's origin (the Playwright fixtures enforce this).
  - "Nothing about the study is stored" (docs/viewer.md) becomes: only frame indexes are stored. A frame index is byte
    offsets, pixel layout and per-frame rescale/window numbers. It holds no UIDs, names, dates, paths, or any header
    text or bytes, and it is keyed by a SHA-256 hash.
- **Anti-goal (§2):** no copying of whole multi-GB files into memory. After this phase, the only whole-file reads left
  are:
  - files with no File Meta, deflated files, and files with no Pixel Data (`readFileHeader`, `render`);
  - files whose frames `indexFrames` cannot locate (`unsupported: "bitpacked" | "fragments_ambiguous"`).

  Each is bounded by `WHOLE_READ_MAX_BYTES = 1024 ** 3` and fails with a coded error past it. Volumes (MPR/VR) and frame
  stacks are assembled frame by frame through the `frame` op. This holds whatever the file size and whether or not the
  frames' rescale values differ (Task 8). The worker reports every whole-file read, and `stats.wholeReads` counts them.
- Worker count is `min(hardwareConcurrency - 2, 8)`, at least 1 (§5.2).
- Grey output holds **stored values** (u16, or i16 sign-extended from BitsStored, masked exactly as
  `render.rs decode_grayscale_values` masks them). Colour output is **RGBA8**, alpha 255. Slope, intercept, VOI and
  invert travel in `TextureMeta` and are applied in shaders, as today.
- Textures from local files are never gzipped (§5.1). `WasmStudySource` defaults to `compression: "none"`.
- Chromium is the supported test browser. Without `ImageDecoder` (Firefox, Safari), the route falls back to
  `createImageBitmap`, then to wasm, by feature detection.
- Performance gates are checked on the reference laptop with `viewer/bench/` (§13). CI runs only `bench/run.mjs --smoke`.

## Review Focus

1. **A wrong or stale BOT** (offsets that don't land on an item tag, or that point inside a fragment) must not decode
   garbage. `index_frames` checks BOT entries and falls back to a scan, and `decodeInto` rejects a span that doesn't
   start with `(FFFE,E000)`. Tests in Task 1 (`wrong_bot_falls_back_to_scan`) and Task 2 (`bad_span_rejected`).
2. **A file replaced on disk** with the same path, size and mtime (restored from a backup) must not reuse a stale index
   into the wrong bytes. The worker checks for the `(7FE0,0010)` tag at the cached `pixelDataOffset` and re-indexes on
   a mismatch. Test in Task 5 (`stale cache entry is re-indexed`).
3. **JPEG colour the browser would get wrong:** RGB without an Adobe transform-0 marker, a 12-bit SOF, lossless SOF3, or
   signed 8-bit data go to wasm, never to `ImageDecoder`. Tests:
   - Task 6: the routing table;
   - Task 9: on-screen pixels for the `sc_jpeg_dcmtk_*` fixtures match the wasm decode within ±2 per channel.
4. **A file cut short inside Pixel Data** (in a fragment, or before the sequence delimiter) is listed as `truncated`.
   It must not hang the scan or crash a worker. Tests in Task 1 (`truncated_is_incomplete`) and Task 5
   (`truncated encapsulated file is listed unreadable`).
5. **Signed grey with BitsStored < 16 and junk in the high bits** (overlay bits, or 12-bit CT stored in 16) must give
   the same modality values as the legacy path. Tests in Task 2 (`signed_12bit_high_bits_masked`) and Task 3
   (equivalence over transcoded fixtures).

---

## Interfaces for later phases (phase 4, WSI, plans against these)

Everything below is final as of this phase. Each block is repeated in the task that produces it.

```ts
// dcmnorm-wasm (bindings/wasm/src/frames.rs)
export interface PixelFacts {
  transferSyntaxUid: string; rows: number; columns: number; samplesPerPixel: number;
  bitsAllocated: number; bitsStored: number; highBit: number; pixelRepresentation: 0 | 1;
  photometricInterpretation: string; planarConfiguration: 0 | 1; numberOfFrames: number;
  encapsulated: boolean; hasIccProfile: boolean; hasModalityLutSequence: boolean;
}
export interface FrameValues {            // grey only; one entry per frame; NaN = absent
  slope: Float64Array; intercept: Float64Array; windowCenter: Float64Array; windowWidth: Float64Array; invert: boolean;
}
export interface FrameIndex {
  version: 1;
  pixel: PixelFacts | null;                // null: no Pixel Data
  pixelDataOffset: number;                 // file offset of the (7FE0,0010) element header; -1 without Pixel Data
  valueOffset: number;                     // first byte of Pixel Data's value
  valueLength: number;                     // native: declared length; encapsulated: through the end of the delimiter item
  complete: boolean;                       // false: the source ends inside Pixel Data
  method: "native" | "eot" | "bot" | "scan" | null;
  spans: Float64Array | null;              // [offset0, length0, offset1, length1, ...] absolute file offsets
  fragments: number;                       // encapsulated fragment count (excluding the BOT item); 0 native
  unsupported: "bitpacked" | "fragments_ambiguous" | "no_pixel_data" | null;   // why spans is null
  values: FrameValues | null;              // null for colour
  header: Uint8Array;                      // source bytes [0, pixelDataOffset): the compact header
}
// Native span: the frame's raw bytes. Encapsulated span: from the first fragment's item tag (FFFE,E000) through the end
// of its last fragment's value. It always begins with an item header; several fragments of one frame are contiguous.
export function indexFrames(source: DatasetSource, options?: { window?: number /* default 4 MiB */; useOffsetTables?: boolean /* default true */ }): FrameIndex;
export function frameDecoderSupport(pixel: PixelFacts): { supported: boolean; reason: string | null };
export class FrameDecoder {
  constructor(pixel: PixelFacts);          // throws "unsupported: <reason>"
  readonly width: number; readonly height: number;
  readonly sampleFormat: "uint16" | "int16" | "rgba8";
  readonly frameBytes: number;             // width * height * (2 | 4)
  decodeInto(span: Uint8Array, out: Uint8Array): void;   // throws "bad frame span: ..." | "output size ..." | codec message
  free(): void;
}
export function singleFrameObject(header: Uint8Array, frameIndex: number, span: Uint8Array, pixel: PixelFacts): Uint8Array; // a 1-frame Part 10
export interface VolumePlan {            // build_volume's geometry and slice order, from compact headers only
  slices: { file: number; frame: number }[];   // file = index into the headers argument; volume slice order
  width: number; height: number; depth: number;
  rowSpacingMm: number; colSpacingMm: number; sliceSpacingMm: number;
  origin: number[]; rowDir: number[]; colDir: number[]; normalDir: number[];
  needsDeshear: boolean;                 // gantry tilt: finishVolume must resample
}
export function planVolume(headers: Uint8Array[]): VolumePlan;      // throws build_volume's own messages (-> VOLUME_UNSUPPORTED)
export interface StoredLayers { width: number; height: number; depth: number; signed: boolean;
  slopes: Float64Array; intercepts: Float64Array }                  // one slope/intercept per layer
export function packStoredLayers(samples: Uint8Array, layers: StoredLayers, opts: {contentKind: "framestack" | "volume";
  windowCenter?: number; windowWidth?: number}): TextureExportResult;   // the quantize rule of pack_frame_stack_texture, no f32 copy
export function finishVolume(samples: Uint8Array, plan: VolumePlan, layers: StoredLayers,
  opts: {targetMaxDim?: number; windowCenter?: number; windowWidth?: number}): TextureExportResult; // deshear and/or downsample, = pack_volume_texture

// Decode worker protocol (viewer/src/core/decode/decode-worker.js): {id, op, ...} -> {id, ok, result | error: {code, message}}
//   frame  {file: {id, readable}, frameIndex, span: [offset, length], pixel: PixelFacts,
//           values: {slope, intercept, windowCenter?, windowWidth?, invert} | null, window?: {windowCenter, windowWidth},
//           output: "texture" | "pixels", icc: "apply" | "ignore", targetMaxDim?: number, pixelDataOffset: number}
//       -> FrameResult {frameIndex, route: "imagedecoder" | "bitmap" | "wasm" | "legacy", width, height,
//                       sampleFormat: "uint16" | "int16" | "rgba8" | "rgb8", dataBytes: Uint8Array (transferred),
//                       readMs, decodeMs, texture?: TextureMeta (output "texture")}
//       "rgb8" happens only on the legacy route. A WSI tile request (icc "ignore", no targetMaxDim, 8-bit RGB/YBR
//       JPEG / J2K / HTJ2K) never takes the legacy route.
//       error codes: FRAME_SPAN_INVALID (re-index with useOffsetTables false), LOCAL_FILE_TOO_LARGE, CANCELLED
//   volumePlan {files: [{id, readable, pixelDataOffset}]} -> VolumePlan   (reads only each file's header bytes)
//   stackPack  {samples (transferred), layers: StoredLayers, window?} -> {texture, dataBytes}   (mixed-rescale stacks)
//   volumeFinish {samples (transferred), plan, layers, targetMaxDim?, window?} -> {texture, dataBytes}
//   Every op's result may carry wholeRead: true (a whole-file read happened); the page sums these into stats.wholeReads.
//   Removed in this phase: frameTexture, stackTexture, volumeTexture (whole-file ops).
//   header {items: [{id, path, readable, size, lastModified, cachedIndex?: CachedFrameIndex}], window?: number}
//       -> readFileHeader results; a "dicom" result gains frameIndex: CachedFrameIndex | null, frameIndexFrom: "cache" | "scan" | null
// CachedFrameIndex = FrameIndex minus header, plus wasmVersion: string; stored only when complete && spans != null.

// viewer/src/core/index/frame-index-cache.js
export function frameIndexKey(entry: {path: string; size: number; lastModified: number}, wasmVersion: string): Promise<string | null>;
export function createFrameIndexCache(opts?: {backend?: Backend; maxEntries?: number}): FrameIndexCache;
// FrameIndexCache: get(key) -> Promise<CachedFrameIndex | null>; put(key, value) -> Promise<void>; delete(key); clear()

// viewer/src/core/decode/frame-route.js
export function chooseRoute(pixel: PixelFacts, opts: {icc: "apply" | "ignore"; targetMaxDim?: number; codestream?: Uint8Array}): "browser-jpeg" | "wasm" | "legacy";
export function codestreamOf(span: Uint8Array, encapsulated: boolean): Uint8Array;
```

**WasmStudySource's public surface stays stable.** Phase 5 adds `source.addObjects` to `wasm-source.js` on another
branch, so the rebase must be mechanical. Phase 3 renames and removes none of the following; it only adds the items
marked "+":
- Constructor options: `provider`, `files`, `paths`, `signal`, `workers`, `maxVolumeBytes`, `textureCacheBytes`,
  `compression`, `createWorker`, `wasmModuleUrl`, `wasmModule`.
  - + `frameIndexCache`, + `wholeReadMaxBytes`.
  - `maxInMemoryBytes` is still accepted, as an alias of `wholeReadMaxBytes`.
- Members: `kind`, `capabilities`, `ready`, `wsReady`, `requestCount`, `lastRequestId`, `bytesReceived`,
  `pingLatencySamplesMs`, `stackSlabBytes`, `stackSlabMinBytes`, `stats` (+ `stats.routes`, + `stats.frameIndex`,
  + `stats.wholeReads`).
- Methods: `can`, `isInteractiveRequest`, `on`, `onRequestComplete`, `hasPendingInteractive`, `connect`,
  `teardownForUnload`, `watchActivity`, `unwatchActivity`, `getAveragePingLatencyMs`, `close`, `selectPatient`,
  `selectedPatientKey`, `studies`, `priors`, `wsRequest`, `cancel`; and the internals `_load`, `_study`, `_file`,
  `_instance`, `_index`, `_loaded`, `_pool`, `_lru`.
- Instance records (`_index.studies.get(uid).instances[]`) gain + `frameIndex` (a `CachedFrameIndex` or null).
  - An instance without one is decoded through the no-span path.
  - `addObjects` should index new files through the same `header` op, so that they get a frame index.

---

### Task 1: `index_frames` in Rust

**Files:**
- Create: `src/dicom_io/frame_index.rs`, `src/dicom_io/frame_index_tests.rs`
- Modify: `src/dicom_io/mod.rs` (module + `pub use frame_index::{index_frames, FrameIndex, FrameIndexMethod, FrameValues, IndexFramesOptions, PixelFacts}`)
- Modify: `src/dicom_io/streaming_transcode.rs`: move `compute_frame_fragment_ranges`'s EOT/BOT-to-fragment mapping into
  `frame_index.rs` as `pub(crate) fn offset_table_fragment_ranges(...)`, and call it from both places.
- Modify: `src/dicom_io/render.rs`. Make the following `pub(crate)`, splitting rescale out of `apply_modality_lut`
  without changing its behaviour:
  - `functional_group_numeric_value`;
  - `resolve_default_window` (already);
  - `resolve_grayscale_invert` (already);
  - `fn resolve_rescale(object, frame_index) -> (f64, f64)`, the slope/intercept lines of `apply_modality_lut`.

**Interfaces:**
- Produces:
  ```rust
  pub struct IndexFramesOptions { pub window: usize, pub use_offset_tables: bool }   // Default: 4 * 1024 * 1024, true
  pub enum FrameIndexMethod { Native, Eot, Bot, Scan }
  pub struct PixelFacts { pub transfer_syntax_uid: String, pub rows: u16, pub columns: u16, pub samples_per_pixel: u16,
      pub bits_allocated: u16, pub bits_stored: u16, pub high_bit: u16, pub pixel_representation: u16,
      pub photometric_interpretation: String, pub planar_configuration: u16, pub number_of_frames: u32,
      pub encapsulated: bool, pub has_icc_profile: bool, pub has_modality_lut_sequence: bool }
  pub struct FrameValues { pub slope: Vec<f64>, pub intercept: Vec<f64>, pub window_center: Vec<f64>, pub window_width: Vec<f64>, pub invert: bool }
  pub struct FrameIndex { pub pixel: Option<PixelFacts>, pub pixel_data_offset: Option<u64>, pub value_offset: u64,
      pub value_length: u64, pub complete: bool, pub method: Option<FrameIndexMethod>, pub spans: Option<Vec<(u64, u64)>>,
      pub fragments: u32, pub unsupported: Option<&'static str>, pub values: Option<FrameValues>, pub header: Vec<u8> }
  pub fn index_frames<R: Read + Seek + ?Sized>(source: &mut R, options: &IndexFramesOptions) -> Result<FrameIndex, ReadError>
  ```
  `ReadError` is `super::types::ReadError`. A source with no File Meta, or a deflated one, is an `Err`; callers route
  those elsewhere.

Algorithm (the parts the tests don't pin down):
- **Header:** parse with `OpenFileOptions::new().read_preamble(Always).from_reader_until_pixel_data` (as
  `read_dicom_reader_for_frame` does). `header` is the source bytes `[0, pixel_data_offset)`, read back in one read.
- **Native:**
  - `frame_len = rows * columns * spp * bits_allocated / 8`;
  - `spans[i] = (value_offset + i * frame_len, frame_len)`;
  - `complete = value_offset + value_length <= size && value_length >= n * frame_len`;
  - `bits_allocated == 1` → `spans: None, unsupported: "bitpacked"`.
- **Encapsulated:** the first item is the BOT. Then, in order:
  - **EOT** when `use_offset_tables`, both (7FE0,0001) and (7FE0,0002) are present and hold `n` entries:
    `span_i = (first_item + eot[i], 8 + eot_len[i])`.
  - **BOT** when `use_offset_tables`, it has `n` entries, they increase strictly from 0, and the last is below the value
    length:
    - `start_i = first_item + bot[i]`;
    - `end_i = start_{i+1}`;
    - the last frame's end comes from scanning item headers from `start_{n-1}` to the delimiter.
    - Read the 8 bytes at `start_0`, `start_{n/2}` and `start_{n-1}`. Any that isn't `(FFFE,E000)` makes the BOT ignored
      (→ scan).
  - **Scan:**
    - Walk item headers with windowed reads. A refill reads `window` bytes starting at the next header, or 64 KiB when
      the fragment just skipped was longer than `window`.
    - Record each fragment's `(item_offset, length, first 8 value bytes)`.
    - Then: `fragments == n` → 1:1. `n == 1` → one span over every fragment.
    - Otherwise, a fragment whose value starts `FF D8` (SOI), `FF 4F FF 51` (SOC+SIZ) or `00 00 00 0C 6A 50 20 20` (JP2
      signature) starts a new frame. If that gives exactly `n` groups those are the spans, else
      `spans: None, unsupported: "fragments_ambiguous"`.
  - `complete`: the delimiter `(FFFE,E0DD)` is inside the source. EOT and BOT verify it with one 8-byte read past the
    last span. No Pixel Data → `pixel: None, unsupported: "no_pixel_data"`.
- **values** (grey only, `spp == 1`): per frame, `resolve_rescale`, `resolve_default_window` (NaN when `None`) and one
  `resolve_grayscale_invert`. This parses the header object only; Pixel Data is never read.

- [ ] **Step 1: Failing tests** in `frame_index_tests.rs`. Objects are built with `test_support.rs` helpers, plus a new
  `pub(crate) fn encapsulated_part10(frames: &[Vec<Vec<u8>>], bot: BotMode, eot: bool) -> Vec<u8>` (fragments per
  frame; `BotMode::{Empty, Correct, Shifted(i64)}`), over `std::io::Cursor`. Write the failing tests first:
  - `native_multiframe_spans`: 3 frames 24×20 u16 → `method Native`, spans `(vo, 960), (vo+960, 960), (vo+1920, 960)`,
    `complete`.
  - `header_is_source_prefix`: `header == bytes[..pixel_data_offset]`, and `bytes[pdo..pdo+4] == [0xE0,0x7F,0x10,0x00]`.
  - `eot_spans` and `bot_spans`: 3 frames → methods `Eot` / `Bot`. Every span starts with `FE FF 00 E0`, and the sum of
    lengths plus the BOT item equals `value_length - 8`.
  - `scan_one_fragment_per_frame` (empty BOT) and `scan_groups_by_soi`: 3 JPEG frames of 2 fragments each, empty BOT →
    3 spans, each covering 2 items.
  - `ambiguous_fragments`: 3 frames, 5 fragments, no markers → `spans None`, `unsupported Some("fragments_ambiguous")`.
  - `wrong_bot_falls_back_to_scan`: `BotMode::Shifted(2)` → `method Scan`, the spans equal those of the `Correct` case.
  - `use_offset_tables_false_scans`: method `Scan`.
  - `truncated_is_incomplete`: cut the source 10 bytes into the last fragment → `complete == false` and no panic. Cut
    before the delimiter → the same.
  - `window_reads_are_bounded`: 2,000 fragments of 100 bytes, window 64 KiB, through a read-counting `Read + Seek`
    wrapper → reads after the header ≤ `ceil(total / 65536) + 4`.
  - `per_frame_values`: `write_synthetic_enhanced` with PixelValueTransformation slopes 1, 2, 3 per frame →
    `values.slope == [1, 2, 3]`. Window NaN when absent.
  - `bitpacked_has_no_spans`: BitsAllocated 1 → `unsupported Some("bitpacked")`.
- [ ] **Step 2:** `cargo test -p dcmnorm frame_index`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `frame_index.rs` as above. Move the offset-table mapping and keep `streaming_transcode`'s
  tests green.
- [ ] **Step 4:** `cargo test -p dcmnorm frame_index && cargo test -p dcmnorm streaming_transcode && cargo clippy ...` (Global
  Constraints command). Expected: PASS, no warnings.
- [ ] **Step 5: Commit** `feat(dicom_io): index_frames - per-frame spans from EOT, BOT or a windowed fragment scan`.

### Task 2: `FrameDecoder` and `single_frame_part10` in Rust

**Files:**
- Create: `src/dicom_io/frame_decoder.rs`, `src/dicom_io/frame_decoder_tests.rs`
- Modify: `src/dicom_io/mod.rs` (`pub use frame_decoder::{FrameDecoder, FrameDecodeError, FrameSampleFormat, frame_decoder_support, single_frame_part10}`)
- Modify:
  - `src/dicom_io/streaming_transcode.rs`: move `SingleFramePixelDataObject` / `FrameDecodeMeta` into `frame_decoder.rs`
    as `pub(crate)` and import them back.
  - `src/dicom_io/render.rs`: make `ybr_to_rgb`, `ybr_rct_to_rgb` and `try_decode_single_frame_object`'s J2K
    MCT/component/precision helpers `pub(crate)`. Keep their bodies.

**Interfaces:**
- Consumes: `PixelFacts` (Task 1).
- Produces:
  ```rust
  pub enum FrameSampleFormat { Uint16, Int16, Rgba8 }
  pub enum FrameDecodeError { Unsupported(&'static str), BadSpan(String), OutputSize { expected: usize, actual: usize }, Codec(String) }
  pub fn frame_decoder_support(facts: &PixelFacts) -> Result<(), &'static str>
  impl FrameDecoder {
      pub fn new(facts: &PixelFacts) -> Result<FrameDecoder, FrameDecodeError>;
      pub fn sample_format(&self) -> FrameSampleFormat;
      pub fn frame_bytes(&self) -> usize;                       // rows * cols * (2 | 4)
      pub fn decode_into(&mut self, span: &[u8], out: &mut [u8]) -> Result<(), FrameDecodeError>;
  }
  pub fn single_frame_part10(header: &[u8], frame_index: usize, span: &[u8], facts: &PixelFacts) -> Result<Vec<u8>, FrameDecodeError>
  ```
- Display messages (the wasm layer forwards them): `"unsupported: {reason}"`, `"bad frame span: {detail}"`,
  `"output size {actual}, expected {expected}"`.

Rules:
- **Supported:**
  - BitsAllocated 8 or 16.
  - SamplesPerPixel 1 (MONOCHROME1/2) or 3 (RGB, YBR_FULL, YBR_RCT, YBR_ICT; YBR_FULL_422 only when encapsulated).
  - Colour only at BitsAllocated 8.
  - Transfer syntax: native (implicit LE, explicit LE, explicit BE), JPEG-LS (`jpeg_ls::decode_codestream`), or any
    whose `TransferSyntaxRegistry` codec has a `PixelDataReader` (decoded through `SingleFramePixelDataObject` over the
    frame's codestream).
  - HTJ2K writes into `out` (grey 16-bit) or a scratch buffer kept in the decoder (8-bit and colour) through
    `htj2k::decode_into`.
  - Otherwise `Unsupported` with one of: `"bits_allocated"`, `"samples_per_pixel"`, `"photometric"` (PALETTE COLOR,
    YBR_PARTIAL_*, native YBR_FULL_422), `"transfer_syntax"` (deflated, video, no decoder).
- **Grey:**
  - `mask = (1 << bits_stored) - 1` (all ones at 16).
  - Unsigned → `raw & mask` as u16.
  - Signed → sign-extend from `bits_stored` as i16.
  - 8-bit is widened the same way.
  - Output is little-endian.
- **Colour:**
  - The effective photometric after decode is the one `normalize_decoded_render_attributes` would leave: YBR is kept
    only for RLE, and for J2K whose codestream `uses_mct == Some(false)`.
  - YBR_FULL → `ybr_to_rgb`; YBR_RCT → `ybr_rct_to_rgb`; planar configuration 1 is de-planarized.
  - Then expand to RGBA with alpha 255. ICC is never applied: routing decides (Task 6).
- **Spans:**
  - An encapsulated span must start with `(FFFE,E000)` and consist of whole items. Their values are joined: borrowed
    when there is one, copied when there are several.
  - Anything else → `BadSpan`.
  - A native span must be exactly `frame_len` long.
  - Big-endian native 16-bit is byte-swapped.
- **`single_frame_part10`:**
  - Parse `header` as a dataset.
  - Keep PerFrameFunctionalGroupsSequence item `frame_index` only (as item 0), and set NumberOfFrames to 1.
  - Drop the EOT elements.
  - Write Pixel Data:
    - native: the span, as OW/OB;
    - encapsulated: an empty BOT, the span's items, and the delimiter.
  - Write it out as Part 10.

- [ ] **Step 1: Failing tests** `frame_decoder_tests.rs`:
  - `matches_legacy_grayscale`: for every grey fixture in `test/files` that `frame_decoder_support` accepts (at least
    `ct.dcm mr.dcm mr_jpegls_lossless.dcm mr_rle.dcm mr_jpeg2000_lossless.dcm jpeg_extended_12bit.dcm explicit_vr_be.dcm
    dx.dcm` and the grey `htj2k_conformance/*`), and for frames 0 and last:
    - span from `index_frames`;
    - `stored * slope + intercept` (from `FrameValues`) == `decode_frame_grayscale_values(object, k).1`, f64-equal
      element by element;
    - fixtures with `has_modality_lut_sequence` are skipped, and the test asserts `modality_lut_sequence.dcm` is one.
  - `matches_legacy_rgb`: `rgb_interleaved rgb_planar sc_jpeg_baseline sc_jpeg_dcmtk_ybr_* wsi.dcm wsi_ybr.dcm` (frames 0
    and last) → the RGB of `out` == `decode_frame_texture_rgb_values(object, k).1` and every alpha is 255. A fixture
    with `has_icc_profile` is asserted and skipped (ICC is the router's job).
  - `signed_12bit_high_bits_masked`: synthetic native signed, BitsStored 12, with bit 15 set on positive samples →
    equals the legacy values.
  - `unsupported_reasons`: `rtdose.dcm` → `"bits_allocated"`; synthetic PALETTE COLOR → `"photometric"`;
    `deflated.dcm` facts → `"transfer_syntax"`.
  - `bad_span_rejected`: an encapsulated span starting 2 bytes late → `BadSpan`. A wrong `out` length → `OutputSize`.
  - `multi_fragment_frame_decodes`: the Task 1 `scan_groups_by_soi` object (JPEG split in 2) decodes equal to the
    unsplit frame.
  - `single_frame_part10_renders_the_same`: for `write_synthetic_enhanced` (per-frame rescale), and for an HTJ2K
    transcode of it: `render_dicom_frame` of `single_frame_part10(header, 2, span)` frame 0 == `render_dicom_frame` of
    the whole object at frame 2 (same bytes).
- [ ] **Step 2:** `cargo test -p dcmnorm frame_decoder`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `cargo test -p dcmnorm frame_ && cargo test -p dcmnorm` (whole crate: the render refactor must not move
  any existing test) and clippy. Expected: PASS.
- [ ] **Step 5: Commit** `feat(dicom_io): FrameDecoder - one span straight to stored u16/i16 or RGBA8`.

### Task 3: wasm exports `indexFrames`, `FrameDecoder`, `singleFrameObject`

**Files:**
- Create: `bindings/wasm/src/frames.rs` (+ `mod frames;` in `lib.rs`). Its TypeScript custom section holds exactly the
  `PixelFacts`, `FrameValues` and `FrameIndex` types and `indexFrames`, `frameDecoderSupport`, `FrameDecoder` and
  `singleFrameObject`. The volume and stack exports are Task 8's.
- Create: `viewer/test/wasm-frames.test.js`
- Modify: `viewer/test/fixtures.mjs`, adding `export function transcodedMultiframe(wasm, ts)`: the 3-frame MR fixture
  transcoded with `wasm.transcode` to `ts`.

**Interfaces:**
- Consumes: Task 1 and Task 2 Rust APIs; `SourceInput` / `JsRandomAccess` from `dataset.rs` (large reads pass through
  up to 16 MiB).
- Produces: the wasm surface in "Interfaces for later phases". `spans` and the `FrameValues` arrays are `Float64Array`.
  `header` is a `Uint8Array` copy. `decodeInto` takes `&[u8]` and `&mut [u8]`: wasm-bindgen copies `out` back.

- [ ] **Step 1: Failing tests** `wasm-frames.test.js` (vendored wasm, `F.loadWasm()`):
  - `indexFrames reads the header and windows only`:
    - a counting `{size, read}` over the HTJ2K transcode;
    - `method` is "bot" or "scan", 3 spans, `complete`;
    - total bytes read ≤ header + 4 MiB + 64 KiB;
    - `header` equals the source prefix.
  - `FrameDecoder equals exportFrameTexture`, for ts in `1.2.840.10008.1.2.1, .1.2.5, .4.80, .4.90, .4.201` and frames
    0..2:
    - `decodeInto` stored values × `values.slope[k]` + `values.intercept[k]`
    - equal `exportFrameTexture(source, {frameIndex: k, compression: "none"})` payload × rescaleSlope + rescaleIntercept,
      within 1e-9.
  - `colour equals exportFrameTextureRgb`: `test/files/sc_jpeg_baseline.dcm` and `wsi.dcm` frame 0 → RGB of the RGBA ==
    `exportFrameTextureRgb` payload.
  - `constructor and decodeInto errors`: PALETTE facts → throws `/^unsupported: photometric/`; a span offset by 2 →
    `/^bad frame span/`; a short `out` → `/^output size/`.
  - `singleFrameObject renders frame k`: `renderFrame(singleFrameObject(header, 1, span, pixel), {frameIndex: 0})` bytes
    == `renderFrame(whole, {frameIndex: 1})`.
- [ ] **Step 2:** `bindings/wasm/build.sh && cd viewer && npm run sync-wasm && node --test test/wasm-frames.test.js`.
  Expected: FAIL (no export).
- [ ] **Step 3:** Implement `frames.rs`, mapping errors to `JsError` with the Rust Display message.
- [ ] **Step 4:** Rebuild, sync, then `npm test`. Expected: PASS (the 76 existing tests plus these).
- [ ] **Step 5: Commit** `feat(wasm): indexFrames, FrameDecoder, singleFrameObject`.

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
  - Usage: `node bench/frame-node.mjs <wasm dir> <file.dcm>...`.
  - It times `indexFrames` and then `FrameDecoder.decodeInto` (mean, p50, p95 over 5 frames, after 1 warm-up) in Node.
  - It prints one JSON line per file: `{file, ts, indexMs, decodeMs: {mean, p50, p95}, wasmBytes, wasmGzipBytes}`.
- Modify: `Cargo.toml`, adding per-package overrides under `[profile.wasm-release.package.<name>]` (opt-level 3) for the
  set that wins (see Step 3). `bindings/wasm/build.sh`: the wasm-opt level, if Step 3 says so.
- Modify: `crates/dcmnorm-jpegls/src/decode.rs`, for hot-loop changes found by profiling (Step 4).
- Test: the existing `cargo test -p dcmnorm-jpegls` suite plus Task 2/3 equivalence tests (bit-exact).

**Interfaces:**
- Consumes: the Task 3 exports.
- Produces: `frame-node.mjs`'s JSON line format (Task 12 reads it into the results file).

- [ ] **Step 1:** Run `frame-node.mjs` with today's build on `$BENCH_DATA/tomo/tomo_*.dcm` (`python3 bench/make_tomo.py`
  makes them). Save the baseline as `viewer/bench/results/<date>-phase3-codec.json` under `"baseline"`.
- [ ] **Step 2:** Build these variants into scratch dirs (`CARGO_TARGET_DIR`, `wasm-bindgen --out-dir`, not `pkg/`):
  - (a) codec crates only at opt-level 3 (`j2k`, `j2k-native`, `j2k-core`, `dcmnorm-jpeg2000`, `dcmnorm-jpegls`,
    `dcmnorm-jpeg`, `dcmnorm-transcode`);
  - (b) (a) plus `dcmnorm`;
  - (c) everything at opt-level 3.

  Run each with `wasm-opt -Os` and with `wasm-opt -O3`. Record every variant's decode means and gzip size in the same
  JSON.
- [ ] **Step 3: Pick by rule.** Take the variant with the lowest HTJ2K + JPEG-LS mean whose gzipped `.wasm` is ≤ 115%
  of the baseline's. Put its overrides in `Cargo.toml` and its wasm-opt level in `build.sh`, with a comment citing the
  JSON. If none fits within 115%, keep the baseline and record why.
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

### Task 5: Frame index in the header pass, IndexedDB cache, the 1 GiB ceiling removed from opening

**Files:**
- Create: `viewer/src/core/index/frame-index-cache.js`, `viewer/test/frame-index-cache.test.js`
- Modify:
  - `viewer/src/core/index/file-index.js`:
    - `readFileHeader` uses `indexFrames` for Part 10, non-deflated files, and drops `encapsulatedComplete`;
    - `DEFAULT_MAX_IN_MEMORY_BYTES` → `WHOLE_READ_MAX_BYTES`, used only by the raw, deflated and no-Pixel-Data branches;
    - items carry `size` and `lastModified` from the provider's `FileEntry`.
  - `viewer/src/core/import/dicom.js`: add `factsFromMetadata(metadata)`, which returns exactly what `headerFacts(doc)`
    returns, from the flat `readJson` metadata.
  - `viewer/src/core/decode/decode-worker.js`, `header` op: `cachedIndex` handling and `window`.
  - `viewer/src/core/decode/wasm-source.js`, `_build`:
    - look up and fill the cache around `readHeaders`;
    - keep `frameIndex` on each instance;
    - count `stats.frameIndex = {cached, scanned}`;
    - the constructor option `frameIndexCache` (a `FrameIndexCache`, or `false`; default
      `createFrameIndexCache()` when `indexedDB` exists, else `false`).
  - `viewer/src/start.js` and `viewer/src/viewer/open-shell.js`: `DcmnormViewer.start({frameIndexCache})` is passed to
    `DVStudySource.wasm`.
  - Add `DcmnormViewer.clearFrameIndexCache(): Promise<void>`.
- Test: `viewer/test/local-file-index.test.js`, `viewer/test/local-wasm-source.test.js`

**Interfaces:**
- Consumes: `wasm.indexFrames` (Task 3).
- Produces: `frameIndexKey`, `createFrameIndexCache`, `memoryBackend()`, `idbBackend({indexedDB, dbName: "dcmnorm-viewer",
  store: "frame-index"})` (signatures in "Interfaces for later phases").
  - Backends implement `{get, put, delete, clear, keys}`, all returning Promises.
  - The cache swallows backend errors (logs one `console.warn` per session) and behaves as a miss.
  - Above `maxEntries` (default 5000) it deletes the least recently used 10%.
- Produces: header results with `frameIndex` / `frameIndexFrom`, and instance records
  `{id, path, readable, size, frames, ts, metadata, frameIndex}`.
- `frameIndexKey`:
  - SHA-256 hex (`crypto.subtle`) of `JSON.stringify([1, wasmVersion, path, size, lastModified])`;
  - `null` when `lastModified` isn't a positive finite number (spooled archive entries are never cached).

- [ ] **Step 1: Failing tests:**
  - `frame-index-cache.test.js`:
    - `key is a hash and never contains the path`: the key matches `/^[0-9a-f]{64}$/`;
    - `no key without lastModified`;
    - `round trip and LRU eviction` (memoryBackend, maxEntries 10, 12 puts → 10 left, the 2 oldest gone);
    - `backend errors are misses` (a backend whose methods reject).
  - `local-file-index.test.js`:
    - `factsFromMetadata equals headerFacts` on every fixture file;
    - `truncated encapsulated file is listed unreadable` (an HTJ2K transcode cut 10 bytes into its last fragment →
      `reason "truncated"`);
    - `the header pass carries a frame index` (3 spans for the multi-frame MR; `frameIndexFrom "scan"`).
  - `local-wasm-source.test.js`:
    - `second open hits the cache`: two `createWasmSource` over the same `MemFile`s, sharing a `memoryBackend` cache →
      `stats.frameIndex` `{cached: 0, scanned: n}` then `{cached: n, scanned: 0}`, and identical metadata;
    - `stale cache entry is re-indexed`: put a cached index whose `pixelDataOffset` is off by 2 → `scanned` counts it,
      and the cache entry is replaced.
  - `no ceiling on opening`:
    - a provider yielding one `{kind: "test-virtual"}` readable of 3 GiB;
    - the test env's `syncSource` synthesizes a native 8-bit 1024×1024 multi-frame Part 10 (3,072 frames) on demand,
      and its `readWhole` throws;
    - → indexed as `dicom`, 3,072 spans, `readWhole` never called, no `too_big`.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
  - The worker's header path for a Part 10, non-deflated file:
    1. If `cachedIndex` is given, check that `read(pixelDataOffset, 4)` is `E0 7F 10 00`. If so, use it.
    2. Otherwise run `indexFrames(source, {window})`.
    3. Then `readJson(source.read(0, pixelDataOffset))` (or of `index.header`) for metadata.
    4. `complete == false` → `unreadable("truncated")`.
  - The page `put`s only complete indexes with spans.
- [ ] **Step 4:** `npm test` PASS; `npm run test:ui` PASS (unchanged specs).
- [ ] **Step 5: Commit** `feat(viewer): frame index in the header pass, IndexedDB frame-index cache, no size ceiling on open`.

### Task 6: The worker's `frame` op: routing, `ImageDecoder`, `FrameDecoder`, legacy

**Files:**
- Create:
  - `viewer/src/core/decode/frame-route.js` (`chooseRoute`, `jpegColourSafe`, `codestreamOf`);
  - `viewer/src/core/decode/browser-jpeg.js`;
  - `viewer/src/core/decode/frame-texture.js`;
  - `viewer/test/frame-route.test.js`, `viewer/test/frame-texture.test.js`.
- Modify: `viewer/src/core/decode/decode-worker.js`:
  - add the `frame` op;
  - delete `frameTexture` and the whole-file cache (`FILE_CACHE_*`, `wholeBytes`, `frameSource`);
  - keep `FrameDecoder` instances in a per-worker Map keyed by `JSON.stringify(pixel)`, at most 32, oldest freed first;
  - add `env.decodeJpeg` (default `browser-jpeg.js decodeJpegRgba` when `ImageDecoder` or `createImageBitmap` exists,
    else `null`).
- Modify: `viewer/src/viewer/gpu-volume-renderer.js`: colour uploads (`_decodeRgbSamples`, `uploadFrameTextureRgb`, the
  colour stack upload, `uploadFrameTextureAuto`'s dispatch) accept `sampleFormat "rgba8"` (`gl.RGBA8`/`gl.RGBA`, 4 bytes
  per texel in byte accounting) beside `"rgb8"`.

**Interfaces:**
- Consumes: `wasm.FrameDecoder`, `wasm.frameDecoderSupport`, `wasm.singleFrameObject`, `wasm.exportFrameTexture(Rgb)`
  (Task 3); `toSyncSource` (`worker-readable.js`).
- Produces: the `frame` op and `FrameResult` exactly as in "Interfaces for later phases", and:
  ```js
  // frame-route.js
  export const BROWSER_JPEG_TS = new Set(["1.2.840.10008.1.2.4.50", "1.2.840.10008.1.2.4.51"]);
  export function chooseRoute(pixel, { icc = "apply", targetMaxDim, codestream } = {}) // "browser-jpeg" | "wasm" | "legacy"
  export function jpegColourSafe(codestream, photometric) // boolean
  export function codestreamOf(span, encapsulated)        // Uint8Array; throws {code: "FRAME_SPAN_INVALID"}
  // browser-jpeg.js
  export async function decodeJpegRgba(codestream, { width, height }) // {rgba: Uint8Array, route: "imagedecoder" | "bitmap"}; throws on failure or size mismatch
  // frame-texture.js
  export function image2dMeta(result, { values, frameIndex, window }) // TextureMeta, contentKind "image2d", compression "none", lossless true
  export function stackMeta(results, { values, frameIndices, window }) // TextureMeta, contentKind "framestack", per-layer windows/invert
  export function sharedRescale(values, frameIndices)                  // {slope, intercept} | null when layers differ
  export function assembleStack(results)                                // Uint8Array, layers in order
  ```
- `chooseRoute` rules, in order:
  - **legacy** if any of these holds:
    - `frameDecoderSupport` says unsupported;
    - `icc === "apply" && pixel.hasIccProfile && samplesPerPixel === 3`;
    - `pixel.hasModalityLutSequence`;
    - `targetMaxDim < max(rows, columns)`.
  - **browser-jpeg** if all of these hold:
    - the TS is in `BROWSER_JPEG_TS`;
    - `bitsAllocated === 8 && pixelRepresentation === 0`;
    - `samplesPerPixel === 1`, or `jpegColourSafe(codestream, photometric)`.
  - else **wasm**.
- `jpegColourSafe` scans markers up to SOS:
  - false unless the SOF is SOF0, SOF1 or SOF2 with precision 8;
  - photometric `RGB` → true only with an APP14 "Adobe" segment whose transform byte is 0;
  - `YBR_FULL` / `YBR_FULL_422` → true unless that Adobe transform byte is 0.
- Worker `frame` flow:
  1. Read the span (`toSyncSource(readable).read(offset, length)`).
  2. Route.
  3. **browser-jpeg:** `env.decodeJpeg`. Grey takes the R channel into u16, colour keeps the RGBA. Any throw falls to
     **wasm**, and the result records the route actually used.
  4. **wasm:** `FrameDecoder.decodeInto` into a fresh `Uint8Array(frameBytes)`.
  5. **legacy:** `singleFrameObject(read(0, pixelDataOffset), frameIndex, span, pixel)`, then
     `exportFrameTexture` / `exportFrameTextureRgb` with `{frameIndex: 0, compression: "none", targetMaxDim, ...window}`.
     Its `TextureMeta` is returned as `texture`.
  6. **No span** (a file whose `frameIndex` is null): `exportFrameTexture(syncSource, {frameIndex})`, as before.
     `file.size > WHOLE_READ_MAX_BYTES` for an encapsulated one → `LOCAL_FILE_TOO_LARGE`.
  7. A `bad frame span` wasm error → `FRAME_SPAN_INVALID`.

- [ ] **Step 1: Failing tests:**
  - `frame-route.test.js`:
    - a table of `(pixel, opts, codestream) → route` covering every rule above;
    - `jpegColourSafe` on the `sc_jpeg_baseline.dcm` and `sc_jpeg_dcmtk_*` codestreams (via `indexFrames` +
      `codestreamOf`), and on a hand-built RGB SOF0 without APP14 (false) and with Adobe transform 0 (true);
    - `codestreamOf` on a 1-item span (a subarray, no copy) and on a 2-item span (joined), plus a bad span (throws
      `FRAME_SPAN_INVALID`).
  - `frame-texture.test.js`:
    - `image2dMeta` field-for-field against `toTextureResponse(exportFrameTexture(...))` for the MR fixture frame 1
      (`sampleFormat`, width, height, `rescaleSlope`/`Intercept` from values, `defaultWindowCenter`/`Width`, `invert`,
      `compression "none"`, `lossless true`);
    - `sharedRescale` null for slopes [1, 2];
    - `assembleStack` ordering.
  - `local-wasm-source.test.js` (in-process worker, `decodeJpeg` stubbed):
    - `frame op routes JPEG baseline to decodeJpeg` (stub called, `route "imagedecoder"`);
    - `a decodeJpeg failure falls back to wasm` (`route "wasm"`, same pixels as an unstubbed run);
    - `PALETTE / ICC / modality LUT take the legacy route`.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement, and the renderer's `rgba8`.
- [ ] **Step 4:** `npm test && npm run test:ui`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer): decode worker frame op - ImageDecoder for JPEG, FrameDecoder, legacy single-frame route`.

### Task 7: WasmStudySource on the frame op

**Files:**
- Modify: `viewer/src/core/decode/wasm-source.js`:
  - `_imageTexture`, `_imageStackTexture`, `_histogram` and `_render` go through `frame` jobs;
  - `compression` defaults to `"none"`;
  - `maxInMemoryBytes` → `wholeReadMaxBytes`;
  - `stats.routes` (counts per route);
  - an in-flight frame map;
  - the header comment's error list is updated.
- Modify:
  - `viewer/src/core/decode/decode-pool.js`: `defaultWorkerCount(n) = max(1, min(n - 2, 8))`, and its header comment.
  - `viewer/src/core/decode/decode-worker.js`: the ops changed below.
  - `viewer/src/viewer/study-store.js`: `STACK_UNSUPPORTED_CODES` gains `"LOCAL_FILE_TOO_LARGE"`.
- Test: `viewer/test/local-wasm-source.test.js`, `viewer/test/local-texture-first.test.js`

**Interfaces:**
- Consumes: `frame` op, `frame-texture.js`, `chooseRoute` (Task 6); instance `frameIndex` (Task 5).
- Produces: unchanged `StudySource` action shapes (study-source.js contract), plus:
  - `stats.routes: {imagedecoder, bitmap, wasm, legacy}`;
  - `stats.frameIndex` (Task 5);
  - `_frame(entry, file, frameIndex, {output, window, targetMaxDim}) -> Promise<FrameResult>`, which shares in-flight
    jobs keyed `${file.id}:${frameIndex}:${output}:${targetMaxDim ?? ""}`.
- Behaviour:
  - **imageTexture:** one `frame` job (`output "texture"`, `icc "apply"`).
  - **imageStackTexture:**
    - When every layer routes to non-legacy and `sharedRescale` is not null: one `frame` job per layer, queued
      `payload.frameIndex` (or the slab's first layer) first, then outward. The stack is assembled with
      `assembleStack` / `stackMeta`. Every job id goes into `entry.jobs`, so a cancel drops the queued ones.
    - When `sharedRescale` is null, the same per-frame jobs are packed by the worker's `stackPack` op (Task 8). Until
      Task 8 lands, such a stack fails `FRAME_STACK_MIXED`.
  - **histogram:** `frame` jobs with `output "pixels"`. Values are `stored * slope + intercept` (grey) or R/G/B from the
    RGBA, through the existing `histogramFromValues`, moved to the page. Legacy-route instances keep the worker's old
    path, over `singleFrameObject`.
  - **render:** the worker's `render` op takes `{file, frameIndex, span, pixel, pixelDataOffset, options}` and renders
    `singleFrameObject(...)` at frame 0. Without a span it reads the whole file (bounded by `wholeReadMaxBytes`).
  - **volumeTexture:** unchanged in this task (Task 8 replaces it).
  - Job affinity is removed except for `volumeTexture` until Task 8.

- [ ] **Step 1: Failing tests** (`local-wasm-source.test.js`):
  - **Updated:** `a file over wholeReadMaxBytes ...` →
    - `studies.render` and `studies.imageStackTexture` of the multi-frame MR **succeed** with `wholeReadMaxBytes: 1000`;
    - a stack whose layers have slopes [1, 2] fails with `FRAME_STACK_MIXED` (Task 8 makes it succeed).
  - `defaultWorkerCount`: 22 → 8, 4 → 2, 2 → 1, undefined → 1.
  - `imageTexture equals the old export` for native, RLE, JPEG-LS, J2K and HTJ2K transcodes of the multi-frame MR, frames
    0-2: modality values from the response equal `exportFrameTexture`'s, and `texture.compression === "none"`.
  - `stack fans out per frame, requested frame first`: an in-process pool with 1 worker records op order. For
    `frameIndex: 2` the first `frame` job is frame 2. `frameCount 3`, and `dataBytes.length === 3 * 24 * 20 * 2`.
  - `cancelling a stack drops its queued frame jobs`: `source.cancel([id])` → `pool.pendingCount()` returns to 0, and
    the request rejects `CANCELLED`.
  - `imageTexture and stack share an in-flight frame`: start both for frame 0 together → one `frame` job for frame 0.
  - `histogram unchanged`: the histogram for the MR frame 1 deep-equals the one recorded from today's implementation (a
    snapshot taken in Step 2 before the change).
  - `no whole read for a multi-frame encapsulated file`: an HTJ2K transcode served through a `readWhole` that throws →
    imageTexture, stack, histogram and render all succeed.
- [ ] **Step 2:** Record the histogram snapshot on the old code. Then run `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run test:ui`, then the built-site run
  (`node scripts/build-site.mjs --out dist/site && DV_UITEST_SITE=dist/site npm run test:ui`). Expected: PASS, with the
  Playwright test counts unchanged.
- [ ] **Step 5: Commit** `feat(viewer): WasmSource decodes frame by frame - no gzip, no whole-file reads, displayed frame first`.

### Task 8: Volumes and mixed-rescale stacks, frame by frame (no whole-file reads)

**Files:**
- Create: `src/dicom_io/volume_frames.rs`, `src/dicom_io/volume_frames_tests.rs`
  - `pub fn plan_volume_from_headers_bytes(headers: &[&[u8]]) -> Result<VolumeFramePlan, VolumeError>`: parses each
    compact header and reuses `volume.rs`'s `extract_file_header`, `plan_volume_from_headers` and `frame_geometry`
    (made `pub(crate)`). It does the same checks with the same error messages.
  - `pub fn pack_stored_layers(samples: &[u8], layers: &StoredLayers, kind: ContentKind, default_window: Option<(f64, f64)>) -> Result<PackedTexture, TextureExportError>`:
    - two passes over the stored values: stats of `stored * slope_k + intercept_k` (min, max, all integral), then
      quantize into the output;
    - the same lossless and quantization rule as `quantize_parts_with_stats`, factored so both call one rule function;
    - no f32 copy of the volume.
  - `pub fn finish_volume(samples: &[u8], plan: &VolumeFramePlan, layers: &StoredLayers, target_max_dim: Option<u32>, default_window: Option<(f64, f64)>) -> Result<PackedTexture, TextureExportError>`:
    - builds the f32 `Volume` from stored values and per-layer rescale;
    - then `deshear_if_needed` and `pack_volume_texture`, exactly as `build_volume_from_bytes` + `pack_volume_texture`
      do today.
- Modify: `bindings/wasm/src/frames.rs`: add `planVolume`, `packStoredLayers` and `finishVolume`, with the TS types in
  "Interfaces for later phases".
- Modify: `viewer/src/core/decode/decode-worker.js`:
  - add the ops `volumePlan`, `stackPack` and `volumeFinish`;
  - delete `stackTexture` and `volumeTexture`;
  - every op returns `wholeRead: true` when it called `readWhole`.
- Modify: `viewer/src/core/decode/wasm-source.js`:
  - `_volumeTexture`:
    1. `volumePlan` (one job).
    2. One `frame` job per slice (`output "pixels"`, no `targetMaxDim`), in parallel, with no affinity.
    3. Assemble the stored layers in plan order into one buffer.
    4. **Fast path:** `sharedRescale` is not null, `!needsDeshear`, and the native max dimension ≤ `targetMaxDim`
       (or no `targetMaxDim`) → the page builds the `"volume"` `TextureMeta` (stored samples, shared slope/intercept,
       the plan's geometry).
    5. **Otherwise:**
       - `volumeFinish` when deshear or downsampling is needed;
       - `stackPack` with `contentKind "volume"` when only the rescale is mixed (the plan's geometry is copied into the
         meta).
    6. Legacy-route slices (Modality LUT Sequence) are layers like the others: they carry their own `rescaleSlope` and
       `rescaleIntercept`.
    7. Colour slices → `VOLUME_UNSUPPORTED`.
  - Bounds:
    - the fast path and `stackPack` need voxels × 2 ≤ `maxVolumeBytes`;
    - `volumeFinish` needs voxels × 4 ≤ `maxVolumeBytes`, as today;
    - past either → `VOLUME_UNSUPPORTED`;
    - `wholeReadMaxBytes` plays no part.
  - `_imageStackTexture`'s mixed-rescale case → `stackPack` with `contentKind "framestack"` (it replaces Task 7's
    `FRAME_STACK_MIXED`).
  - `stats.wholeReads` sums the workers' `wholeRead` flags.
- Modify: `viewer/src/start.js`, `viewer/src/viewer/open-shell.js`: `DcmnormViewer.start({wholeReadMaxBytes})` is passed
  to `DVStudySource.wasm` (hosts on small-memory devices; the Playwright case below).
- Test: `viewer/test/local-wasm-source.test.js`, `viewer/test/wasm-frames.test.js`, `viewer/test/ui/local-viewer.spec.js`;
  fixtures: add `F.enhancedVolume(wasm, {frames, rows, cols, ts, slopes?, tilt?})` to `fixtures.mjs`, an Enhanced
  CT-like multi-frame with per-frame positions.

**Interfaces:**
- Consumes: the `frame` op and `frame-texture.js` (Task 6); `_frame` (Task 7); `volume.rs` internals.
- Produces: `planVolume`, `packStoredLayers`, `finishVolume`, the worker ops `volumePlan`, `stackPack` and
  `volumeFinish`, and `stats.wholeReads` (all in "Interfaces for later phases").

- [ ] **Step 1: Failing tests:**
  - **Rust** `volume_frames_tests.rs`, each comparing against `build_volume_from_bytes` + `pack_volume_texture`
    (`TextureMeta` and payload byte-equal):
    - `plan_matches_build_volume`: `write_synthetic_stack` (40 single-frame files, shuffled) and `write_synthetic_enhanced`
      → the same slice order, dims, spacing, origin and directions;
    - `pack_stored_layers_matches_quantize`: the same stack with intercepts [-1024, -1000, ...] (mixed) → equal to
      `pack_frame_stack_texture` over the decoded f32 frames;
    - `finish_volume_matches_deshear_and_downsample`: a tilted synthetic stack (needsDeshear) and `target_max_dim` 16;
    - `plan_errors_keep_their_messages`: inconsistent Rows/Columns → the message `PERMANENT_VOLUME_ERROR_RE` matches.
  - **Node** `local-wasm-source.test.js`, using a `readWhole` that throws:
    - `volume from an HTJ2K multi-frame without a whole read`: `enhancedVolume` 32 frames 64×64 HTJ2K → modality
      values equal `exportVolumeTexture` over the whole bytes, and `stats.wholeReads === 0`;
    - `mixed-rescale volume and stack`: slopes alternating 1 and 2 → the volume and the stack both succeed, and they
      equal `exportVolumeTexture` / `exportFrameStackTexture` over the whole bytes;
    - `downsampled volume`: `targetMaxDim` 32 → it equals `exportVolumeTexture` with `targetMaxDim` 32;
    - `volume over maxVolumeBytes`: `VOLUME_UNSUPPORTED`.
  - **Playwright** `local-viewer.spec.js`, `a multi-frame volume larger than the whole-read ceiling opens in MPR`:
    - `DcmnormViewer.start({provider, wholeReadMaxBytes: 65536})` over `enhancedVolume` (64 frames 128×128 HTJ2K, about
      1 MB, so over the test ceiling);
    - open MPR → the three planes draw, there is no console error, and `window.__dvSource.stats.wholeReads === 0`.
- [ ] **Step 2:** `cargo test -p dcmnorm volume_frames`, `npm test`, `npm run test:ui`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement: Rust, then wasm (`bindings/wasm/build.sh`, `npm run sync-wasm`), then the worker and source.
- [ ] **Step 4:** `cargo test -p dcmnorm`, clippy, `npm test`, `npm run test:ui`, and the built-site run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(viewer): volumes and mixed-rescale stacks assembled frame by frame - no whole-file reads`.

### Task 9: Browser tests: `ImageDecoder` colour, the IndexedDB cache, OPFS readables

**Files:**
- Modify: `viewer/test/ui/local-viewer.spec.js`; `viewer/test/fixtures.mjs` (JPEG fixtures copied from `test/files`)
- Modify: `viewer/src/core/providers/worker-readable.js`. `openReadable` turns a `TypeError` from
  `createSyncAccessHandle({mode: "read-only"})` into `{code: "LOCAL_OPFS_UNSUPPORTED", message: "OPFS read-only access needs Chromium 121 or later"}`.
  Add a comment with the Chromium 121 note (the phase 1-2 deferred item).

**Interfaces:**
- Consumes: `stats.routes`, `stats.frameIndex` (Tasks 5 and 7) through `window.__dvSource` (the debug handle the open
  shell already exposes; add it if absent, as `window.__dvDecodePool` is).

- [ ] **Step 1: Failing specs:**
  - `JPEG baseline decodes in the browser with the right colours`:
    - open `sc_jpeg_baseline.dcm` and the five `sc_jpeg_dcmtk_*` files;
    - `stats.routes.imagedecoder` ≥ 1, and `routes.wasm` ≥ 1 for any the router sends to wasm;
    - for each image, the canvas centre pixel read through `gl.readPixels` of the drawn frame is within ±2 per channel
      of `exportFrameTextureRgb`'s pixel at the same image coordinate, computed in the page with the vendored wasm.
  - `a reopen uses the frame index cache`:
    - open the multi-frame HTJ2K fixture → `stats.frameIndex.scanned ≥ 1`;
    - reload and open again → `cached ≥ 1, scanned 0`;
    - `DcmnormViewer.clearFrameIndexCache()`, then reload → `scanned ≥ 1`.
  - `IndexedDB holds no patient data`: after an open, read every record in `dcmnorm-viewer/frame-index` and
    `JSON.stringify` it (typed arrays as arrays). It contains none of the fixture's PatientName, PatientID, StudyInstanceUID
    or file paths.
  - `an OPFS readable opens` (deferred from phases 1-2):
    - an init script writes the CT fixture into OPFS;
    - the host page calls `DcmnormViewer.start({provider})`, where `readable()` returns `{kind: "opfs", handle}`;
    - the image draws, with no console error.
- [ ] **Step 2:** `npm run test:ui`. Expected: the new specs FAIL until the debug handle and the OPFS code are wired.
- [ ] **Step 3:** Implement the missing wiring.
- [ ] **Step 4:** `npm run test:ui` and the built-site run. Expected: PASS.
- [ ] **Step 5: Commit** `test(viewer): ImageDecoder colours, frame-index cache, OPFS readables in Chromium`.

### Task 10: Bench stages for the new path, the gates, a stricter smoke

**Files:**
- Modify: `viewer/bench/lib.mjs`:
  - serve `viewer/` as the root, with the bench page at `/bench/index.html` and wasm at `/app/vendor/dcmnorm-wasm/`, so
    the bench can import `../src/core/...`;
  - fix the `startsWith(base)` check to `startsWith(base + sep)` (deferred minor).
- Modify: `viewer/bench/worker.js`, `viewer/bench/main.js`, `viewer/bench/run.mjs`. New stages per file:
  - `indexFrames_{64k,1m,4m}_cold`: `{ms, reads, fragments, method}`, through `wasm.indexFrames` with a counting
    source;
  - `decode_framedecoder` (and `decode_framedecoder_copy` for JPEG: `ImageDecoder` + `copyTo`): `{n, mean, p50, p95}`;
  - `pipe_frs_framedecoder_{cold,warm}`: the pool → `texSubImage3D`, as today's `pipe_*`;
  - `source_{cold,warm}`, which drives the real viewer path: `createWasmSource({provider})` over the picked file, then:
    - `readyMs`;
    - `firstMs` (`studies.imageTexture` frame 0 for a multi-frame file, or the centre tile's frame for a WSI);
    - `allMs` (`studies.imageStackTexture` of every frame for tomo; 60 centre tiles as `imageTexture` for WSI);
    - `routes`.
- Create: `viewer/bench/gates.mjs`: `node bench/gates.mjs <results.json> [--baseline results/2026-12-11-full.json]`
  prints one line per gate (`PASS`/`FAIL`/`MISSING`, measured value, gate, §3 baseline) and exits 1 on any FAIL. Gates
  (dataset names as `fetch-slides.sh` / `make_tomo.py` write them):

  | Id | Dataset | Measure | Gate | §3 |
  |---|---|---|---|---|
  | G1 | tomo HTJ2K | `decode_framedecoder.mean` | ≤ 120 ms | 333 ms |
  | G2 | tomo JPEG-LS | `decode_framedecoder.mean` | ≤ 120 ms | 358 ms |
  | G3 | 3DHISTECH-2 | `indexFrames_4m_cold.ms` | ≤ 1,000 ms | 750 ms |
  | G4 | 3DHISTECH-2 | `pipe_frs_imagedecoder_cold` first / all | ≤ 25 / ≤ 75 ms | 17 / ~60 ms |
  | G5 | 3DHISTECH-1 | `pipe_frs_imagedecoder_cold` all | ≤ 180 ms | ~145 ms |
  | G6 | tomo HTJ2K | `source_cold` first / all | ≤ G1 + 50 ms / ≤ 2,000 ms | 0.6 s / 5.5 s |
  | G7 | tomo native | `source_cold` first / all | ≤ 100 / ≤ 600 ms | 65 / 300 ms |
  | G8 | CMU-1 JP2K | `decode_framedecoder.mean` | ≤ 9 ms | 9 ms |
  | R1 | tomo J2K | `decode_framedecoder.mean`, `source_cold` | recorded, no gate | 1,107 ms / 15 s |
- Modify: `viewer/bench/README.md`: the new stages, `gates.mjs`, and the gate table.

**Interfaces:**
- Consumes: the wasm exports (Task 3), `createWasmSource` (Task 7).
- Produces: the result JSON keys above (Task 12 records them). `--smoke` now asserts that each smoke dataset has the
  keys `indexCold, indexFrames_4m_cold, decode_framedecoder, pipe_frs_framedecoder_cold, source_cold`, plus every
  finite number (the deferred minor "smoke doesn't assert expected stage keys").

- [ ] **Step 1: Failing check:** `node bench/run.mjs --smoke`. Expected: FAIL (missing keys).
- [ ] **Step 2:** Implement the stages, `gates.mjs` and the smoke key list.
- [ ] **Step 3:** `node bench/run.mjs --smoke` → `smoke ok`. Then `node bench/gates.mjs bench/out/smoke.json` → all
  `MISSING` (no laptop datasets), exit 0. (`MISSING` is not a failure; only `FAIL` exits 1.)
- [ ] **Step 4:** `npm test` (unchanged) PASS.
- [ ] **Step 5: Commit** `feat(viewer bench): frame-API stages, viewer-path stage, gates against spec section 3`.

### Task 11: The `simd128` bundle experiment (§7.6)

**Files:**
- Modify:
  - `bindings/wasm/build.sh`: add `--simd`, which builds with profile `wasm-release-simd` (inherits `wasm-release`,
    `opt-level = 3`) and `RUSTFLAGS="-C target-feature=+simd128"`, into `bindings/wasm/pkg-simd/`.
    `platform_independent` stays on, so JPEG output is identical.
  - `Cargo.toml`: the `[profile.wasm-release-simd]`.
- Create: `viewer/bench/results/<date>-phase3-simd.json` (the measurement, always).
- If it ships (Step 3), also modify:
  - `viewer/scripts/sync-wasm.mjs`: copy `pkg-simd/` to `app/vendor/dcmnorm-wasm-simd/` when present, with the same
    version check;
  - `decode-worker.js` init: if `WebAssembly.validate` accepts a 1-function `v128` probe module, load
    `../../../app/vendor/dcmnorm-wasm-simd/dcmnorm_wasm.js`, else the plain module;
  - `.github/workflows/release.yml` and `lint.yml`'s viewer job: build both;
  - `viewer/scripts/build-site.mjs` closure: include the SIMD files;
  - `docs/viewer.md`: one line.

**Interfaces:**
- Consumes: `frame-node.mjs` (Task 4).
- Produces: either the SIMD bundle with the loader rule above, or a recorded "not shipped" decision. Nothing else
  depends on it.

- [ ] **Step 1:** Build `--simd`. Run `frame-node.mjs` on both bundles over the four tomo files, plus 100 tiles of each
  slide. Run the Task 2/3 equivalence tests against the SIMD bundle
  (`DV_WASM_DIR=bindings/wasm/pkg-simd node --test test/wasm-frames.test.js`; add `DV_WASM_DIR` support to
  `fixtures.mjs vendoredWasmDir`).
- [ ] **Step 2:** Write the JSON: means for both bundles, gzip sizes, and equivalence results.
- [ ] **Step 3: Decide by rule.** Ship only if both hold:
  - the HTJ2K and JPEG-LS frame means are each ≥ 20% lower;
  - every equivalence test passes byte-identically.

  Otherwise keep only the `--simd` build flag and the JSON, and add a "not shipped: <numbers>" line to
  `viewer/bench/README.md`.
- [ ] **Step 4:** If shipped: `npm test`, `npm run test:ui`, the built-site run, and a site-build test asserting that
  both bundles are in the precache. Expected: PASS.
- [ ] **Step 5: Commit** `perf(wasm): simd128 bundle experiment - <shipped | not shipped>, with measurements`.

### Task 12: Recorded laptop run, compared against §3 and §13; docs

**Files:**
- Create: `viewer/bench/results/<date>-phase3.json` (the full `run.mjs` output) and `viewer/bench/results/<date>-phase3-gates.txt`
  (`gates.mjs` output).
- Modify:
  - `viewer/bench/README.md`: a "Phase 3 results" table with each gate's §3 baseline, measured value and PASS/FAIL, and
    the Task 4 and Task 11 decisions.
  - `docs/viewer.md`:
    - the intro sentence about storage (see Global Constraints);
    - "Current limits": the ceilings list becomes the remaining whole-read cases (no File Meta, deflated, no Pixel Data,
      frames that can't be located);
    - document `wholeReadMaxBytes` for hosts;
    - add `frameIndexCache` / `clearFrameIndexCache` to the host API section;
    - `{kind: "bytes"}` unchanged.
  - `docs/superpowers/specs/2026-12-11-browser-viewer-design.md` (spec deltas, as accepted by the controller):
    - §5.2 gains one bullet: "The frame index cache in IndexedDB holds only byte offsets, pixel layout and per-frame
      rescale/window numbers, keyed by SHA-256 of `[version, wasmVersion, relative path, size, lastModified]`. Headers
      and metadata are never stored, so a header is parsed on every open (about 430 ms for a 25k-item
      PerFrameFunctionalGroups header)."
    - §3's "Header ... Done once and cached" row becomes "Done once per open".
    - §4 option 1's "cached in IndexedDB by `(name, size, lastModified)`" points to §5.2.
  - `viewer/PORTED_FROM.md`: the decode path is no longer SafeBridge's (`decode-worker.js`, `wasm-source.js`), with one
    line on what changed.

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1:** On the reference laptop:
  - `bindings/wasm/build.sh && cd viewer && npm run sync-wasm`;
  - set `BENCH_DATA` so that `slides/` and `tomo/` exist (`bench/fetch-slides.sh`, `python3 bench/make_tomo.py`);
  - then run `node bench/run.mjs bench/results/<date>-phase3.json $BENCH_DATA/slides/*/*.dcm $BENCH_DATA/tomo/*.dcm`.
  - Expected: the file is written, and no stage has `error`.
- [ ] **Step 2:** `node bench/gates.mjs bench/results/<date>-phase3.json --baseline bench/results/2026-12-11-full.json | tee bench/results/<date>-phase3-gates.txt`.
  - Expected: G3-G8 PASS.
  - G1 or G2 FAIL is reported, not blocking: the miss goes into the README table with the Task 4 and Task 11 numbers,
    and it is listed in the final report for the owner.
- [ ] **Step 3:** Docs as listed.
- [ ] **Step 4:** Final green check:
  - `cargo fmt --all --check`, clippy (Global Constraints command), `cargo test -p dcmnorm`, `cargo test -p dcmnorm-jpegls`;
  - `cd viewer && npm test && npm run test:ui`;
  - the built-site UI run;
  - `node bench/run.mjs --smoke`.
  - Expected: all PASS.
- [ ] **Step 5: Commit** `docs(viewer): phase 3 benchmark results against spec section 3; frame index cache and limits`.

---

## Decisions made by the planner

1. **The IndexedDB cache stores no header bytes and no metadata,** only offsets, pixel layout facts and per-frame
   rescale/window numbers. It is keyed by SHA-256 of `[version, wasmVersion, path, size, lastModified]`.
   - Why: docs/viewer.md promises that nothing about the study is stored. §3 says the 25k-item header parse (430 ms) is
     "done once and cached", but caching it would put PHI on disk. So the header is parsed on every open, and the
     frame-index scan is what the cache saves.
   - The key uses the relative path, not just the name (§4 says name): two `IM0001` files in different folders are
     common.
   - Archive entries (no `lastModified`) are not cached.
   - Cost: the header is re-parsed on every open, about 430 ms for a 25k-item PerFrameFunctionalGroups WSI header
     (spec §3).
   - Accepted by the controller. Recorded as a spec delta to §5.2 (and §3, §4) in Task 12's docs step.
2. **`FrameDecoder` is built from `PixelFacts`, not from a header** (§7.2 says "from that header"). Facts are a few
   numbers, so every worker can build a decoder in microseconds, even for a file whose header has 25k
   PerFrameFunctionalGroups items. The compact header is still returned by `indexFrames` for `singleFrameObject` and
   phase 4's `describeWsiHeaders`.
3. **The page owns the frame index, and jobs carry spans.** Workers stay stateless, multi-frame files lose worker
   affinity, and a stack's frames decode in parallel on all workers.
4. **A "legacy" route over a single-frame object** (`singleFrameObject` + today's texture export) covers what
   `FrameDecoder` does not: PALETTE COLOR, ICC-managed colour in the 2D viewer, the Modality LUT Sequence, 32-bit, and
   downsampling via `targetMaxDim`. It reads one frame, never the file, so the 2D viewer's colour is unchanged. WSI
   (`icc: "ignore"`) never uses it.
5. **Stacks and volumes whose layers have different rescale values** are decoded frame by frame like the rest.
   - The worker requantizes the stored layers with `packStoredLayers`: the same lossless/quantize rule as today's stack
     export, in two passes, with no f32 copy. One `TextureMeta` holds one slope/intercept.
   - Deshear (gantry tilt) and `targetMaxDim` downsampling run in `finishVolume` over the assembled stored samples,
     bounded by `maxVolumeBytes` as today.
   - So no volume or stack reads a whole file (controller ruling).
6. **The 1 GiB ceiling** is removed for every Part 10, non-deflated file with Pixel Data whose frames `indexFrames`
   can locate. It stays (renamed `WHOLE_READ_MAX_BYTES`, set per host with `wholeReadMaxBytes`) only for:
   - no File Meta;
   - deflated;
   - no Pixel Data;
   - frames that can't be located (BitsAllocated 1, or fragments that can't be grouped into frames).
7. **Colour is RGBA8 end to end,** and the renderer learns `rgba8` instead of the worker repacking to RGB.
   `ImageDecoder` output and WSI both want RGBA.
8. **The `ImageDecoder` route** is limited to 8-bit unsigned SOF0/1/2 JPEG. RGB photometric needs an Adobe transform-0
   marker. Everything else goes to wasm (§5.2).
9. **Optimisation levels:** codec crates move to `opt-level = 3` inside the main bundle when the gzip size stays
   ≤ 115% (Task 4). Planning probes measured HTJ2K 359 → 206 ms and JPEG-LS 412 → 275 ms. The separate `simd128` bundle
   stays the §7.6 experiment, with a ship rule.
10. **G1 and G2 (≤ 120 ms) are reported, not blocking.** The codec (`j2k`, `dcmnorm-jpegls`) is about 95% of the time,
    and the planning probe could not show that opt-level and JPEG-LS work alone reach 120 ms. The phase ends green on
    tests, and the gates file records the numbers for the owner.
11. **The worker count changes to §5.2's `min(hc - 2, 8)`** (today `min(hc - 1, 4)`).
12. **Phase 1-2 deferred items folded in:**
    - the OPFS readable is browser-tested (Task 9);
    - the Chromium 121 note and a coded error (Task 9);
    - the bench smoke asserts stage keys, and the bench server path check is fixed (Task 10).

    "Archive entries are file Blobs" is already in the spec (commit 5eb3fa9), so nothing is left to do.
13. No `SharedArrayBuffer`: GitHub Pages can't send COOP/COEP headers, so stacks are assembled on the page from
    transferred per-frame buffers.
