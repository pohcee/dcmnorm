### Task 1: `index_frames` in Rust

**Files:**
- Create: `src/dicom_io/frame_index.rs`, `src/dicom_io/frame_index_tests.rs`
- Modify: `src/dicom_io/mod.rs` (module + `pub use frame_index::{index_frames, FrameIndex, FrameIndexMethod, FrameValues, IndexFramesOptions, PixelFacts}`)
- `src/dicom_io/streaming_transcode.rs` is **not** touched.
  - `compute_frame_fragment_ranges` needs the full fragment list, which the EOT and BOT modes deliberately never
    enumerate, so it is not reused.
  - Spec §7.1's "reuses `compute_frame_fragment_ranges`" is corrected in Task 12.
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
    - `start_i = first_item + eot[i]`;
    - `end_i = start_{i+1}`, or for the last frame the delimiter's offset, found by scanning item headers from
      `start_{n-1}`;
    - `span_i = (start_i, end_i - start_i)`, so a multi-fragment frame spans all of its items.
    - `eot_len[i]` is only a cross-check: it must be ≤ `end_i - start_i - 8`, else ignore the EOT (→ BOT, then scan).
    - The item tag is checked at `start_0`, `start_{n/2}` and `start_{n-1}`, as for the BOT.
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
  - `eot_multi_fragment_spans`: 3 frames of 2 fragments with an EOT → 3 spans of 2 items each, equal to the
    `bot_spans` spans of the same frames.
  - Fragment contents for every test: each frame's first fragment starts with `FF D8` (a minimal SOI-led JPEG-like
    payload), and continuation fragments start with `00`. The marker-grouping tests depend on this.
  - `scan_one_fragment_per_frame` (empty BOT) and `scan_groups_by_soi`: 3 JPEG frames of 2 fragments each, empty BOT →
    3 spans, each covering 2 items.
  - `ambiguous_fragments`: 3 frames, 5 fragments, no markers → `spans None`, `unsupported Some("fragments_ambiguous")`.
  - `wrong_bot_falls_back_to_scan`: `BotMode::Shifted(2)` → `method Scan`, the spans equal those of the `Correct` case.
  - `use_offset_tables_false_scans`: method `Scan`.
  - `truncated_is_incomplete`: cut the source 10 bytes into the last fragment → `complete == false` and no panic. Cut
    before the delimiter → the same.
  - `window_reads_are_bounded`: 2,000 fragments of 100 bytes, window 64 KiB, through a read-counting `Read + Seek`
    wrapper → reads after the header ≤ `ceil(total / 65536) + 4`.
  - `per_frame_values`:
    - `write_synthetic_enhanced` writes slope `1 + k/8` and intercept `-50k` per frame, to a file: open it with
      `std::fs::File`.
    - → `values.slope[0..3] == [1.0, 1.125, 1.25]` and `values.intercept[0..3] == [0.0, -50.0, -100.0]`.
    - Window NaN when absent.
  - `bitpacked_has_no_spans`: BitsAllocated 1 → `unsupported Some("bitpacked")`.
- [ ] **Step 2:** `cargo test -p dcmnorm frame_index`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `frame_index.rs` as above.
- [ ] **Step 4:** `cargo test -p dcmnorm frame_index && cargo clippy ...` (Global Constraints command). Expected: PASS, no
  warnings.
- [ ] **Step 5: Commit** `feat(dicom_io): index_frames - per-frame spans from EOT, BOT or a windowed fragment scan`.

