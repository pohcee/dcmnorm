### Task 2: `FrameDecoder` and `single_frame_part10` in Rust

**Files:**
- Create: `src/dicom_io/frame_decoder.rs`, `src/dicom_io/frame_decoder_tests.rs`
- Modify: `src/dicom_io/mod.rs` (`pub use frame_decoder::{FrameDecoder, FrameDecodeError, FrameSampleFormat, frame_decoder_support, single_frame_part10}`)
- Modify:
  - `src/dicom_io/streaming_transcode.rs`: move `SingleFramePixelDataObject` / `FrameDecodeMeta` into `frame_decoder.rs`
    as `pub(crate)` and import them back.
  - `src/dicom_io/render.rs`: make `ybr_to_rgb` and `ybr_rct_to_rgb` `pub(crate)`. Keep their bodies.
  - `io.rs`'s object-based J2K helpers are left untouched. The MCT check uses
    `dcmnorm_jpeg2000::codestream::uses_mct(codestream)`, and component/precision checks use
    `dcmnorm_jpeg2000::codestream::read_siz(codestream)`.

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
    - On `DecodeIntoError::LayoutMismatch`, fall back to the registry decode (`htj2k::decode` / the
      `PixelDataReader`) and copy.
  - Classic J2K and JPEG-LS have no decode-into: they decode to a `Vec` and copy (one extra frame copy, accepted).
  - A J2K/HTJ2K codestream whose SIZ disagrees with the facts (component count, or a precision above BitsStored — the
    cases `try_decode_single_frame_object` corrects for) → `Unsupported("codestream_mismatch")`, raised from
    `decode_into`. The worker then takes the legacy route for that frame (Task 6).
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
    dx.dcm`, plus HTJ2K (`.4.201`) and J2K (`.4.90`) transcodes of `mr.dcm` and `ct.dcm` made in the test with the
    transcoder; the `htj2k_conformance/*.j2k` files are raw codestreams and are not used), for frames 0 and last:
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
    `deflated.dcm` facts → `"transfer_syntax"`; an HTJ2K grey transcode whose facts claim SamplesPerPixel 3 →
    `decode_into` returns `Unsupported("codestream_mismatch")`.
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

