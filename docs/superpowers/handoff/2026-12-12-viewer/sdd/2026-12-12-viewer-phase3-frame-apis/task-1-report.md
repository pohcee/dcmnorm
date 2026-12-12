# Task 1 report: `index_frames` in Rust

Status: DONE_WITH_CONCERNS (the concerns are deviations from the brief, explained below; all gates are green)

Commit: `fede301 feat(dicom_io): index_frames - per-frame spans from EOT, BOT or a windowed fragment scan`

## What was done
- `src/dicom_io/frame_index.rs` (new): `index_frames`, `IndexFramesOptions` (default window 4 MiB, use_offset_tables
  true), `FrameIndexMethod`, `PixelFacts`, `FrameValues`, `FrameIndex`. These match the brief's interface exactly.
  - Native: the spans are arithmetic. `complete` is computed as the brief says. BitsAllocated 1 gives `spans: None`,
    `unsupported: "bitpacked"`.
  - Encapsulated, tried in order:
    - EOT. Both tables must have n entries, the starts must increase strictly, the item tag must be present at the
      first, middle and last start, the tail walk must reach the delimiter or EOF, and every `eot_len[i]` must be
      ≤ `end_i - start_i - 8`.
    - BOT. It must have n entries, start at 0 and increase strictly, and its last offset must fall inside the source.
      It then gets the same three tag checks and the same tail walk.
    - Windowed scan. A refill is `window` bytes, or 64 KiB after a fragment longer than the window. The scan then
      groups the fragments: 1:1, or all of them as one frame when n == 1, or by SOI / SOC+SIZ / JP2 markers. Otherwise
      the result is `fragments_ambiguous`.
  - `complete` is true when the delimiter was reached. `value_length` runs through the end of the delimiter item, or
    to EOF when there is none.
  - No Pixel Data gives `pixel: None`, `pixel_data_offset: None` and `unsupported: "no_pixel_data"`. A source with no
    File Meta is an `Err` (`NotDicom`). A deflated source is an `Err` (`UnsupportedTransferSyntax`).
  - `values` (grey only): per frame `resolve_rescale` and `resolve_default_window` (NaN when absent), plus one
    `resolve_grayscale_invert`.
  - `has_icc_profile` checks the top-level ICC Profile and the ICC Profile of every OpticalPathSequence item.
  - `header` is `[0, pdo)`. It is read in one read of `pdo + 4` bytes, which also confirms that the (7FE0,0010) tag is
    at `pdo`.
- `src/dicom_io/render.rs`:
  - `functional_group_numeric_value` is now `pub(crate)`.
  - New `pub(crate) fn resolve_rescale(object, frame_index) -> (f64, f64)`, split out of `apply_modality_lut`
    unchanged: the same lines, which `apply_modality_lut` now calls.
- `src/dicom_io/mod.rs`: adds the module and the cfg(test) `frame_index_tests` module, and the `pub use` the brief
  gives. The module is not cfg-gated, so it compiles for wasm32.
- `src/dicom_io/test_support.rs`:
  - `BotMode::{Empty, Correct, Shifted(i64)}`;
  - `encapsulated_part10(frames, bot, eot)`: JPEG Baseline, with the EOT written as OV with lengths;
  - `native_part10(rows, cols, bits_allocated, frames)`.
- `streaming_transcode.rs` is untouched.

## Tests
- RED: `cargo test -p dcmnorm --lib frame_index` failed with E0583 (`file not found for module frame_index`) after
  the tests and the mod wiring were written.
- GREEN: 15/15 pass in `frame_index_tests.rs`. These are every test the brief lists, plus `no_pixel_data_and_no_meta`.
  - `window_reads_are_bounded` measured 5 reads after the header against a bound of 8: one 8-byte read of the BOT
    header, then 4 window reads.
- `cargo test -p dcmnorm`: 503 passed, 0 failed, 1 ignored.
- `cargo fmt --all --check` is clean.
- The Global Constraints clippy command (`--release --locked --workspace --all-targets ... -D warnings`) is clean.
- `cargo check -p dcmnorm-wasm --target wasm32-unknown-unknown` builds. Its two unused-import warnings in dcmnorm are
  already there without this change.

## Deviations / decisions (please review)
1. **The header is parsed with `from_reader_deferring(BufReader, None, |_| false, false, stop_at_pixel_data = true)`,
   not `from_reader_until_pixel_data`.**
   - The latter returns `Ok(None)` for every encapsulated transfer syntax, so it cannot index encapsulated data.
   - The deferring reader stops at the top-level PixelData header for both native and encapsulated data, and reports
     where the value starts.
   - `source_len` is passed as `None`, so `Ok(None)` can only mean deflated. It is then reported as
     `UnsupportedTransferSyntax { uid }`, with the uid re-read from the meta.
   - `pixel_data_offset` is `value_offset - 12` (explicit VR) or `- 8` (implicit VR), and is verified against the
     tag bytes.
2. **Native YBR_FULL_422 uses 2 samples per pixel in `frame_len`,** as `render.rs frame_layout` does. The brief's
   formula would give wrong spans for that photometric.
3. **`fragments` in EOT/BOT mode is `n - 1 + (fragments in the last frame)`.** Those modes don't walk the fragments by
   design, so the count is exact only when every earlier frame has one fragment. The scan count is always exact. The
   field's doc comment says so. This matters if the bench (Task 10) reports `fragments` for EOT/BOT files.
4. **First fragment and markers.** In marker grouping, the first fragment always starts a group even without a marker.
5. **Truncated sources.**
   - The last span is clipped to EOF, or to the end of what was walked, and `complete == false`.
   - In offset-table mode, a tail walk that hits a tag that is neither an item nor the delimiter rejects that table.
   - A tail walk that hits EOF keeps the table and is marked incomplete.
6. **No BOT item at all** (the first thing after the Pixel Data header isn't an item) gives method `Scan` with
   `fragments_ambiguous`.
7. The source is always read from offset 0 (it is seeked to the start). Offsets are absolute in the source.

## Concerns
- Only deviations 1 and 3 are worth a reviewer's eye. Everything else follows the brief.

## Files
- $REPO/src/dicom_io/frame_index.rs
- $REPO/src/dicom_io/frame_index_tests.rs
- $REPO/src/dicom_io/render.rs
- $REPO/src/dicom_io/mod.rs
- $REPO/src/dicom_io/test_support.rs

## Fix round 1

Commit: `fix(dicom_io): index_frames bounds frame counts, scan memory and defined-length values`. The reviewer accepted
deviations 1-3.

1. **Unbounded NumberOfFrames.**
   - A new `check_frames` runs before anything is allocated per frame. It decides by returning an **error**:
     `ReadError::Io` of kind `InvalidData`, context "checking NumberOfFrames against Pixel Data". The `index_frames`
     doc comment says so.
     - Native: the bits per frame (Rows x Columns x samples x BitsAllocated) are computed with checked arithmetic,
       and must be > 0. `frames x bits` is checked too, and must be ≤ `value_length x 8`. Undefined length is bounded
       by `size - value_offset`.
     - Encapsulated: `frames` must be ≤ `value_length / 8`, where `value_length` is the defined length or
       `size - value_offset`.
   - Native span math uses saturating arithmetic.
   - The BOT size check is now `u64::from(bot_len) != frames as u64 * 4`, with no usize overflow on wasm32.
   - `read_at(source, limit, pos, len)` clamps `len` to `limit - pos` before it allocates.
   - `frame_values` no longer pre-reserves capacity.
   - `index_native`'s `complete` is now `defined && value_offset + value_length <= size`. The old `>= n*frame_len`
     clause is guaranteed by `check_frames`, which errors first.
2. **Scan memory.**
   - The walk counts every fragment but stores only the first `keep = max(64 x frames, 65536)`, at 16 B each plus Vec
     overhead. Past that the scan reports `fragments_ambiguous`, with an exact `fragments` count and an accurate
     `complete`.
   - The tail walk of the EOT/BOT modes stores no fragments: `keep` is 0, and it uses `count` and `last_end`.
   - Why this bound: 64 fragments per frame is far more than real multi-fragment JPEG/J2K frames use. 65536 covers
     small-n files with many fragments, and costs at most about 1 MiB.
3. **Defined-length encapsulated Pixel Data.**
   - An `Extent { value_offset, limit, defined_end, keep }` bounds every read and walk at `min(size, value end)`.
   - The walk finishes at `defined_end`, which acts as the delimiter, and `value_length` is the defined length.
   - Trailing elements are never walked.
4. **Pinning tests added:**
   - `implicit_vr_native` (the 8-byte header path);
   - `explicit_vr_big_endian_native` (the BE tag check);
   - `deflated_is_unsupported_transfer_syntax`;
   - `eot_length_too_long_falls_back_to_bot`.
5. **Complexity check: no change was needed.**
   - `InMemDicomObject::get` is a binary search, and `Value::items()` returns a slice, so `.get(frame_index)` is O(1).
   - `functional_group_numeric_value` and `resolve_default_window` are therefore O(log k) per frame, and
     `frame_values` is O(n log k), not O(n²).

New tests:
- `huge_number_of_frames_is_an_error`: NumberOfFrames "4000000000" on 3-frame native, BOT-encapsulated and
  empty-BOT-encapsulated files;
- `hostile_rows_columns_is_an_error`: 65535² x 16 bits; and 65535⁴ bits x 3 frames, which overflows u64;
- `scan_caps_stored_fragments`: 70,000 fragments for 3 frames, SOI-led, so marker grouping would succeed without
  the cap;
- `defined_length_encapsulated_stops_at_value_end`: BOT, scan and empty BOT, followed by a (FFFC,FFFC) trailing
  element;
- the 4 pinning tests above.

The test fixtures gained `native_part10_ts(ts, ...)`, `deflated_part10()` and a local `EXPLICIT_VR_BIG_ENDIAN` UID
constant (the dictionary's is deprecated as retired).

RED, with the new tests run against the pre-fix `frame_index.rs` (HEAD~1):
- `defined_length_encapsulated_stops_at_value_end`, `hostile_rows_columns_is_an_error` and
  `scan_caps_stored_fragments` FAILED.
- `huge_number_of_frames_is_an_error` hung, filling a 4e9-entry `with_capacity`. I killed it after more than 60 s,
  so that bug is real.
- The 4 pinning tests passed, as expected.

GREEN:
- `cargo test -p dcmnorm --lib frame_index`: `ok. 23 passed; 0 failed`.
- `cargo test -p dcmnorm`: `ok. 511 passed; 0 failed; 1 ignored`, and `ok. 1 passed`.
- `cargo fmt --all --check`: clean.
- `cargo clippy --release --locked --workspace --all-targets --exclude dcmnorm-node --exclude dcmnorm-python
  --exclude dcmnorm-java -- -D warnings`: `Finished`, no warnings.
- `cargo check -p dcmnorm-wasm --target wasm32-unknown-unknown`: `Finished`, nothing from frame_index.

Remaining note: for huge legitimate files, per-frame memory (spans, values) is bounded by about size/8 frames
(encapsulated). That is proportional to the file, as the reviewer asked, not to a constant.
