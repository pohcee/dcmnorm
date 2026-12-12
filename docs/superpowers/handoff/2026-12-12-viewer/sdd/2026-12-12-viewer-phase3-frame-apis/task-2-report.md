# Task 2 report: FrameDecoder and single_frame_part10

Status: DONE_WITH_CONCERNS (the concerns are small, listed below)

## Commits
- `a7e3dd3` fix(dicom_io): index_frames caps frames at 2^22 and reports ImpossibleNumberOfFrames (carried over from the Task 1 review)
- `79de885` feat(dicom_io): FrameDecoder - one span straight to stored u16/i16 or RGBA8

## What was done

### Task 1 review carry-overs
- `crates/dcmnorm-object/src/error.rs`: new variant `ReadError::ImpossibleNumberOfFrames { detail: String }`. It displays as `"impossible NumberOfFrames: {detail}"`. No exhaustive `match` on `ReadError` exists anywhere in the workspace, so adding the variant breaks nothing. `ApiError::from` maps it to `InvalidDicom` through its `_` arm.
- `src/dicom_io/frame_index.rs`: added `pub(crate) const MAX_FRAMES = 1 << 22`. Its doc comment gives the reasoning: 48 bytes per frame keeps an index under about 200 MB, and a 25k-tile WSI level or tomo/cine data sits two orders of magnitude below the cap. `check_frames` now applies the cap first, and every impossible-count case returns the new variant.
- Tests: `assert_invalid_data` now matches the variant, and the existing hostile-count tests use it. New test `frame_count_ceiling`: a native 1x1 8-bit header declaring 2^22+1 frames, with a Pixel Data length big enough to hold them, so only the cap can reject it. It also checks that 30,000 frames are still accepted.

### FrameDecoder (`src/dicom_io/frame_decoder.rs`, new)
- The public API matches the brief: `FrameSampleFormat`, `FrameDecodeError` (Display strings as specified; `Codec` displays as `"decode failed: {m}"`), `frame_decoder_support`, `FrameDecoder::{new, sample_format, frame_bytes, decode_into}` and `single_frame_part10`. All are re-exported from `dicom_io/mod.rs`.
- `FrameDecodeMeta` and `SingleFramePixelDataObject` moved here from `streaming_transcode.rs` as `pub(crate)`, and `streaming_transcode.rs` now imports them.
- `render.rs`: `ybr_to_rgb` and `ybr_rct_to_rgb` are now `pub(crate)`. So is `maybe_repair_zeroed_lower_half_chroma`, which was not in the brief; see Decisions. No function bodies changed.
- Codecs:
  - Native: implicit LE, explicit LE, explicit BE. Big-endian 16-bit is byte-swapped.
  - JPEG-LS uses `jpeg_ls::decode_jpeg_ls_codestream`. In the source this is `decode_codestream`, re-exported under that name.
  - HTJ2K uses `htj2k::decode_into`. Grey 16-bit decodes straight into `out` and is then masked in place. 8-bit grey and colour go through a scratch buffer kept in the decoder. On `LayoutMismatch` it falls back to the registry `PixelDataReader`.
  - Any other transfer syntax with a registry reader goes through `SingleFramePixelDataObject`.
  - MPEG and deflated report `transfer_syntax`.
- A J2K or HTJ2K codestream whose SIZ component count differs from SamplesPerPixel, or whose max precision is above BitsStored, returns `Unsupported("codestream_mismatch")` from `decode_into`. These checks use `codestream::locate`, then `read_siz` / `uses_mct`.
- Grey output follows `decode_grayscale_values`: mask to BitsStored (all ones at 16 bits), then sign-extend when PixelRepresentation is 1. A missing BitsStored falls back to BitsAllocated, as `read_render_metadata` does.
- Colour output: the effective photometric is the one `normalize_decoded_render_attributes` would leave (YBR is kept only for RLE, and for J2K with `uses_mct == Some(false)`). YBR_FULL/ICT use `ybr_to_rgb`, YBR_RCT uses `ybr_rct_to_rgb`, planar data is de-planarized, and alpha is 255. ICC is never applied.
- Spans: an encapsulated span must be whole items from `(FFFE,E000)` to the end of the span. One item is borrowed; several are concatenated. Anything else is `BadSpan`. A native span must be exactly one frame long.
- `single_frame_part10`:
  - parses the header (preamble required, as `FrameIndex::header` has it);
  - keeps per-frame item `frame_index` as the only item and sets NumberOfFrames to 1;
  - drops (7FE0,0001), (7FE0,0002) and (7FE0,0003);
  - writes native Pixel Data as raw OB/OW bytes, or encapsulated Pixel Data as an empty BOT plus the span's items.

## Tests (`src/dicom_io/frame_decoder_tests.rs`, new)
- RED: with the module registered but empty, `cargo test -p dcmnorm frame_decoder` failed to compile (E0432, unresolved imports). For the carry-overs, RED was E0425/E0599 (`MAX_FRAMES` and `ImpossibleNumberOfFrames` did not exist).
- GREEN:
  - `cargo test -p dcmnorm --lib frame_`: 103 passed.
  - `cargo test -p dcmnorm`: 519 passed, 1 ignored, plus doctests 1 passed.
  - `cargo test -p dcmnorm-object`: 26 passed.
  - `cargo fmt --all --check` is clean, and the CI clippy command (`--release --locked --workspace --all-targets ... -D warnings`) is clean.
  - `bindings/wasm`: `cargo check --target wasm32-unknown-unknown --release` compiles. The two unused-import warnings it prints (`encode_jpeg_ls_frame`, `decode_jpeg_xl_fragment_into`) are not new.
- `matches_legacy_grayscale` runs every `test/files/*.dcm` that passes `frame_decoder_support`, frames 0 and last, comparing f64 bit-for-bit. It checked: bad_sequence, ct, dx, jpeg2000_tiny, jpeg_extended_12bit, mr, mr_jpeg2000_lossless, mr_jpegls_lossless, mr_rle, mr_small, nometa, overlay*, sc, us2, voi_lut_sequence, vr_un. It also checks HTJ2K (.201), J2K (.90) and explicit-BE transcodes of mr.dcm and ct.dcm. It asserts that modality_lut_sequence.dcm is skipped as a LUT file.
- `matches_legacy_rgb` covers:
  - rgb_interleaved, rgb_planar, explicit_vr_be, sc_jpeg_baseline, all six sc_jpeg_dcmtk_ybr_*, wsi.dcm and wsi_ybr.dcm;
  - a native YBR_FULL file and a hand-encoded RLE YBR_FULL file (this build has no RLE encoder);
  - HTJ2K and J2K transcodes of rgb_interleaved.
  - A mutation check confirmed the RLE case catches a wrong YBR-retention rule.
- `signed_12bit_high_bits_masked`, `unsupported_reasons`, `bad_span_rejected` (also checks the native short span), `multi_fragment_frame_decodes` and `single_frame_part10_renders_the_same` (native, and an HTJ2K transcode; PNG render bytes are equal, and decoded values equal legacy frame 2) all pass.

## Decisions and deviations
1. **explicit_vr_be.dcm is RGB, not grey** (60x80, planar 1), so the brief's grey list was wrong about it. It moved to the RGB test. Big-endian grey is covered by an explicit-BE transcode of mr.dcm and ct.dcm instead.
2. **wsi.dcm and wsi_ybr.dcm both have ICC profiles.** The brief says to assert and skip such files. I compare them against `decode_frame_rgb_values` instead, which is the same `render_rgb_frame` without the ICC step. That checks more than a skip would, and the test asserts that exactly those two carry ICC.
3. **dx2.dcm (J2K, BitsStored 14 over a wider codestream)** returns `codestream_mismatch` as designed. The grey test skips such files and asserts there is at most one.
4. **Chroma repair kept.** `render_rgb_frame` runs `maybe_repair_zeroed_lower_half_chroma` on interleaved YBR, so the decoder runs it too to keep values identical. It costs one scan of the frame, and only for YBR. A native interleaved YBR span is copied to scratch for this.
5. **`multi_fragment_frame_decodes`** uses real JPEG rather than the Task 1 fake-JPEG object, which cannot be decoded. It takes sc_jpeg_baseline's codestream split in two, three times over, with an empty BOT. That is the same shape as `scan_groups_by_soi`: the scan finds 6 fragments and groups them into 3 frames.
6. **Carry-overs are a separate commit** ahead of the brief's feat commit, so the error-type change can be reviewed on its own.

## Concerns
- `single_frame_part10` reports a header parse failure, or a `frame_index` past the per-frame items, as `BadSpan("header: …")` / `BadSpan("frame N, but M per-frame functional group items")`. The brief's error enum has no better-fitting variant.
- Colour with PlanarConfiguration > 1 is reported as `Unsupported("photometric")`. The brief names no reason for that case.
- Frame sizes that overflow `usize` (wasm32: a frame bigger than 4 GB) become `Codec("frame too large")` from `new()`.
- I did not rebuild or sync the wasm bundle, since no `bindings/wasm` code changed. Task 3 will need `build.sh` + `sync-wasm` once it adds the bindings.
