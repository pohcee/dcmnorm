# Native Video, Stage 1 (Foundation and MPEG-2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** dcmnorm reads and writes MPEG-2 video DICOM with its own Rust code on every target, on a base (test clips, containers, index, segments, colour) that H.264 and HEVC reuse.

**Architecture:** A new DICOM-free crate, `dcmnorm-video`, unwraps the container, indexes the whole stream, splits it into independently decodable segments and decodes them in parallel. `src/dicom_io/mpeg.rs` becomes a dispatcher: MPEG-2 goes to the new crate, H.264 and HEVC keep using FFmpeg until their stages land.

**Tech Stack:** Rust 2021, rayon (native only), thiserror; Docker, FFmpeg and pydicom for making and checking test clips.

**Spec:** `docs/superpowers/specs/2026-12-15-native-video-codecs-design.md`

## The other stages

Each stage gets its own plan, written when the one before it has landed, because its details depend on what that stage settles. Stage 1 is this plan.

| Stage | Delivers |
|---|---|
| 2 | H.264 decode (fork of `rust_h264` 0.6.1) |
| 3 | H.264 encode, MP4/MOV writer, every movie path, `renderMovie` everywhere |
| 4 | HEVC decode (fork of `rust_h265` 0.4.1) |
| 5 | WebAssembly video operations, viewer playback, Save Movie |
| 6 | FFmpeg removed from code, builds, packages and docs |

## Global Constraints

- `crates/dcmnorm-video`: `#![forbid(unsafe_code)]`, no C, no platform-specific code paths, no DICOM types.
- Integer arithmetic only wherever a value affects pixels or encoded bytes. One thread and many give identical output, native and wasm32.
- Nothing may panic, hang or allocate unboundedly on damaged input. Frame dimensions are checked before allocation.
- A stream using an unsupported tool is refused by name. Damaged frames are reported, never silently concealed.
- `.100` encode: up to 720x480 at 30 fps or 720x576 at 25 fps. `.101` encode: exactly 1280x720 or 1920x1080. Grey or colour, bare stream.
- Unspecified colour means BT.601 limited range. Decoded output is 8-bit RGB, or grey when SamplesPerPixel is 1.
- `test/files/video/` stays at or under 15 MB across all stages; stage 1 uses at most 4 MB. No patient data. Every real clip has a recorded source and licence that allows redistribution.
- Ordinary `cargo test` needs no FFmpeg, Docker or network.
- Internal crates are pinned `=0.30.1`, like the others; `python3 scripts/check-versions.py` must pass.
- CI lints with Rust 1.98.0: run `scripts/lint.sh` before each commit. Commit messages follow the repo's `type(scope): text` form.

## Review Focus

1. A long video whose file has one keyframe or only open GOPs: every frame comes out once, in order, with none missing at segment joins. Test in Task 4 and Task 6.
2. NumberOfFrames that disagrees with the stream: the stream's count wins, the attribute is corrected and the CLI prints a warning. Test in Task 9.
3. A cine at 10 or 60 fps converted to MPEG-2: 10 fps works and keeps its DICOM timing; 60 fps is refused for `.100` with a pointer to `.102`. Test in Task 9.
4. Trailing padding: a zero byte (even-length rule) or null packets after the last picture are not a damaged frame. Test in Task 7.
5. A truncated upload: rendering frame 0 still works, converting the file fails and names the first damaged frame. Test in Task 9.

## File Structure

| File | Responsibility |
|---|---|
| `test/files/video/make_clips.py`, `Dockerfile`, `make.sh` | Make synthetic and real clips and wrap them as DICOM |
| `test/files/video/manifest.json`, `SOURCES.md` | What each clip is, its expected frames, its licence |
| `crates/dcmnorm-video/src/lib.rs` | Public types, `index`, `decode_segment`, `decode_frames` |
| `.../src/frame.rs`, `color.rs` | `Frame` and planes; conversion to and from RGB and grey, scaling |
| `.../src/container/{mod,ts,ps,mp4}.rs` | Detect the container, return the elementary stream |
| `.../src/bits.rs` | Bit reader and writer |
| `.../src/segment.rs` | Codec-independent segment planning |
| `.../src/mpeg2/{headers,vlc,idct,motion,decode,encode}.rs` | MPEG-2 |
| `src/dicom_io/video.rs` | DICOM side: pixel data to frames, label rules, attributes |
| `src/dicom_io/mpeg.rs` | Dispatch between native and FFmpeg; FFmpeg backends unchanged |

---

### Task 1: Test clips

**Files:**
- Create: `test/files/video/{Dockerfile,make.sh,make_clips.py,manifest.json,SOURCES.md}`, `test/files/video/{mpeg2,h264}/*`
- Test: `test/files/video/check_clips.py`

**Interfaces:**
- Produces: `manifest.json`, a list of `{"file", "codec": "mpeg2"|"h264"|"hevc", "container": "bare"|"ts"|"ps"|"mp4", "transfer_syntax", "dicom", "width", "height", "frames", "fps": [num, den], "interlaced", "grey", "markers": bool, "damaged_frames": [int], "kind": "synthetic"|"real", "decoded_sha256": null}`. `decoded_sha256` is filled in Task 6.
- Produces: the frame marker. In clips with `markers: true`, the top 16 rows hold 16 blocks of 16x16 pixels from the left, block `b` white (235) if bit `b` of the frame number is set, else black (16).

- [ ] **Step 1:** Write `check_clips.py`. It fails unless: every manifest file exists, every DICOM opens with pydicom with matching Rows, Columns, NumberOfFrames and TransferSyntaxUID, PixelData is one fragment, every `real` entry appears in `SOURCES.md`, and the directory is at most 15 MB.
- [ ] **Step 2:** Run `python3 test/files/video/check_clips.py`. Expected: FAIL, no manifest.
- [ ] **Step 3:** Write `Dockerfile` from `debian:trixie-slim` with `ffmpeg`, `python3-numpy`, `python3-pydicom`, and `make.sh`, which builds it and runs `make_clips.py` with the repo mounted. Synthetic patterns come from numpy with a fixed seed: an ultrasound-like sector with moving speckle, an endoscopy-like textured tunnel with camera motion, and a moving test chart.
- [ ] **Step 4:** Generate these clips (MPEG-2, 352x288 and 25 fps unless stated), at most 60 frames each:

| Name | Covers |
|---|---|
| `intra` | I frames only |
| `ipb_closed`, `ipb_open` | Two B-frames, GOP 12, closed and open GOPs |
| `one_keyframe` | A single I frame at the start |
| `interlaced_frame`, `interlaced_field` | Frame pictures with field motion and DCT; field pictures. FFmpeg cannot write field pictures: take `interlaced_field` from a real or conformance source whose licence allows it, else build it in Task 6 with a test-only writer and record that |
| `grey` | SamplesPerPixel 1 |
| `odd_size` | 355x287 |
| `hd` | 1280x720, 10 frames, `.101` |
| `ipb_closed` again as `.ts`, `.ps`, `.mp4` | Containers |
| `truncated` | `ipb_closed` cut at 60% of its bytes |
| `h264_small` | 64x64 H.264 in MP4, `.102`, 5 frames, for the bindings' load checks (Task 10) |
| `flipped` | `ipb_closed` with 3 bytes changed inside one B picture |

- [ ] **Step 5:** Find at least one freely licensed real clip (CC0, public domain or CC-BY), medical if possible, with no patient details visible. Cut to 60 frames or fewer, encode as MPEG-2, record URL, author and licence in `SOURCES.md`. Look at extracted frames yourself before adding it. If none qualifies, say so in `SOURCES.md` and in the task report.
- [ ] **Step 6:** Run `test/files/video/make.sh && python3 test/files/video/check_clips.py`. Expected: PASS, at most 4 MB.
- [ ] **Step 7:** Commit: `test(video): synthetic and real MPEG-2 clips wrapped as DICOM`.

### Task 2: The crate, frames and colour

**Files:**
- Create: `crates/dcmnorm-video/{Cargo.toml,README.md,LICENSE-MIT,LICENSE-APACHE}`, `src/{lib,frame,color}.rs`, `tests/color.rs`
- Modify: `Cargo.toml` (workspace member), `packaging/README.md` (twelve crates become thirteen)

**Interfaces:**
- Produces:

```rust
pub enum VideoCodec { Mpeg2, H264, Hevc }
pub enum VideoError {
    Unsupported(String),                    // names the tool or format
    Damaged { frame: Option<u32>, reason: String },
    NotVideo(String),
    TooLarge { width: u32, height: u32 },
    InvalidInput(String),
}
pub struct Rational { pub num: u32, pub den: u32 }
pub enum ChromaFormat { Grey, Yuv420, Yuv422, Yuv444 }
pub enum Matrix { Bt601, Bt709, Bt2020 }
pub struct ColorInfo { pub matrix: Matrix, pub full_range: bool }   // Default: Bt601, limited
pub enum Samples { U8(Vec<u8>), U16(Vec<u16>) }
pub struct Plane { pub width: usize, pub height: usize, pub samples: Samples }
pub enum FrameStatus { Good, Damaged(String) }
pub struct Frame {
    pub width: usize, pub height: usize, pub bit_depth: u8, pub chroma: ChromaFormat,
    pub color: ColorInfo, pub planes: Vec<Plane>, pub status: FrameStatus,
}
// color.rs
pub fn to_rgb8(frame: &Frame, width: usize, height: usize) -> Vec<u8>;
pub fn to_grey8(frame: &Frame, width: usize, height: usize) -> Vec<u8>;
pub fn from_rgb8(rgb: &[u8], width: usize, height: usize) -> Result<Frame, VideoError>;
pub fn from_grey8(grey: &[u8], width: usize, height: usize) -> Result<Frame, VideoError>;
```

- [ ] **Step 1:** Write `tests/color.rs`:
  - `known_colours_round_trip`: flat 16x16 red, green, blue, white, black and mid-grey images through `from_rgb8` then `to_rgb8` differ by at most 3 per channel.
  - `white_is_limited_range`: `from_rgb8` of white gives luma 235 and chroma 128; black gives luma 16.
  - `grey_round_trip`: all 256 values through `from_grey8` then `to_grey8` differ by at most 1.
  - `bt709_differs_from_bt601`: one saturated-green frame gives different RGB under the two matrices.
  - `ten_bit_white`: a 10-bit frame with luma 940 and chroma 512 gives (255, 255, 255).
  - `odd_sizes`: 5x3 RGB converts both ways without panicking, with chroma planes 3x2.
  - `scaling_keeps_flat_colour`: a flat 16x16 frame scaled to 40x9 stays flat.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video`. Expected: FAIL to compile.
- [ ] **Step 3:** Implement. `Cargo.toml` follows `crates/dcmnorm-jpegls/Cargo.toml`, with `authors = ["The dcmnorm Developers"]`, rayon under `cfg(not(target_arch = "wasm32"))`, and `include = ["/src/**", "/README.md", "/LICENSE-APACHE", "/LICENSE-MIT"]` (tests use repo fixtures). Colour uses 16-bit fixed-point coefficients with rounding; chroma is upsampled bilinearly, sited as MPEG-2 does (left, vertically centred).
- [ ] **Step 4:** Run `cargo test -p dcmnorm-video`, `cargo check -p dcmnorm-video --target wasm32-unknown-unknown`, `python3 scripts/check-versions.py`. Expected: all pass.
- [ ] **Step 5:** Commit: `feat(video): dcmnorm-video crate with frames and colour conversion`.

### Task 3: Containers

**Files:**
- Create: `crates/dcmnorm-video/src/container/{mod,ts,ps,mp4}.rs`, `tests/containers.rs`

**Interfaces:**
- Consumes: `VideoCodec`, `VideoError`.
- Produces:

```rust
pub enum Container { Bare, MpegTs, MpegPs, Mp4 }
pub fn detect(data: &[u8]) -> Container;
/// The first video track of `codec` as a bare stream (H.264 and HEVC as Annex B, with their
/// parameter sets in front). Borrowed when the input is already bare.
pub fn elementary_stream(data: &[u8], codec: VideoCodec) -> Result<Track<'_>, VideoError>;
/// `incomplete` says what the container lost (a cut MP4, missing transport packets). The frames that
/// are there still decode; converting the whole video must fail with this reason.
pub struct Track<'a> { pub stream: Cow<'a, [u8]>, pub incomplete: Option<String> }
```

- [ ] **Step 1:** Write tests:
  - `same_stream_in_every_container`: `ipb_closed` from `.ts`, `.ps` and `.mp4` equals the bare stream byte for byte, ignoring trailing zero bytes.
  - `wrong_codec_is_named`: asking for H.264 in the MPEG-2 `.mp4` gives `NotVideo` whose text contains `MPEG-2`.
  - `length_prefixes_become_start_codes`: a hand-built MP4 with `avc1`/`avcC`, 4-byte lengths, one SPS, one PPS and one 5-byte NAL gives the three NALs, each after `00 00 00 01`.
  - `audio_is_ignored`: a TS with an extra audio PID built in the test gives the same video.
  - `damaged_containers_do_not_panic`: every truncation length of the three files at a 997-byte step, and 2,000 single-byte changes with a fixed seed, return `Ok` or `Err`.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --test containers`. Expected: FAIL.
- [ ] **Step 3:** Implement. TS: 188-byte packets and 192-byte M2TS, PAT then PMT. PS: pack and PES headers. MP4: `moov` before or after `mdat`, `stco` and `co64`, sample tables validated against the file length before use. Fragmented MP4 (`moof`) returns `Unsupported("fragmented MP4")`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(video): read MPEG-TS, MPEG-PS and MP4 video tracks`.

### Task 4: Index and segments

**Files:**
- Create: `crates/dcmnorm-video/src/{bits,segment}.rs`, `src/mpeg2/{mod,headers}.rs`, `tests/index.rs`
- Modify: `crates/dcmnorm-video/src/lib.rs`

**Interfaces:**
- Produces:

```rust
pub struct Limits { pub max_width: u32, pub max_height: u32 }       // Default: 8192 x 8192
pub struct AccessUnit { pub offset: usize, pub len: usize, pub display_index: u32,
                        pub keyframe: bool, pub reference: bool }
pub struct Segment { pub units: Range<u32>, pub frames: Range<u32> }
pub struct VideoIndex { pub codec: VideoCodec, pub width: u32, pub height: u32,
    pub frame_rate: Option<Rational>, pub color: ColorInfo, pub interlaced: bool,
    pub units: Vec<AccessUnit>, pub segments: Vec<Segment> }
impl VideoIndex { pub fn frame_count(&self) -> u32; pub fn segment_of(&self, frame: u32) -> Option<usize>; }
pub fn index(stream: &[u8], codec: VideoCodec, limits: &Limits) -> Result<VideoIndex, VideoError>;
```

Segment rule: a segment starts at every keyframe. Pictures shown before an open GOP's keyframe belong to the **previous** segment, whose `units` therefore run on through that keyframe and those pictures. The new segment decodes the keyframe again and skips them. `frames` ranges never overlap and together cover every frame. `index` returns `Unsupported` for H.264 and HEVC in this stage. Two field pictures of one frame are one access unit.

- [ ] **Step 1:** Write tests against the manifest: `index_matches_manifest` (size, frame count, rate, interlaced for every undamaged clip); `display_order_is_a_permutation`; `closed_gops_do_not_overlap` (no unit in two segments); `open_gops_cover_every_frame_once` (`frames` ranges join up, and at least one unit is in two segments); `one_keyframe_is_one_segment`; `too_large_is_refused` (a header patched to 4095x4095 with limits of 1024 gives `TooLarge`); `no_video_is_an_error` (empty, 1 KB of zeros, and a PNG).
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --test index`. Expected: FAIL.
- [ ] **Step 3:** Implement start-code scan, sequence, sequence extension, display extension, GOP, picture and picture coding extension headers. MPEG-1 streams return `Unsupported("MPEG-1 video")`, as do 4:2:2, 4:4:4 and scalable extensions by name.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(video): index MPEG-2 streams and plan parallel segments`.

### Task 5: MPEG-2 intra decoding

**Files:**
- Create: `crates/dcmnorm-video/src/mpeg2/{vlc,idct,decode}.rs`, `tests/common/mod.rs`, `tests/mpeg2_decode.rs`
- Modify: `crates/dcmnorm-video/src/lib.rs`

**Interfaces:**
- Produces:

```rust
/// Frames of `wanted` that belong to `segment`, in display order. Skips pictures none of them needs.
pub fn decode_segment(stream: &[u8], index: &VideoIndex, segment: usize, wanted: Range<u32>)
    -> Result<Vec<Frame>, VideoError>;
/// Frames of `wanted`, segments in parallel on native builds; calls `sink` in display order.
pub fn decode_frames(stream: &[u8], index: &VideoIndex, wanted: Range<u32>,
    sink: &mut dyn FnMut(u32, Frame) -> Result<(), VideoError>) -> Result<(), VideoError>;
pub(crate) fn idct(block: &mut [i32; 64]);          // mpeg2::idct
```

`tests/common/mod.rs` provides `clip(name) -> Clip { data, entry }` and `read_marker(&Frame) -> u16`.

- [ ] **Step 1:** Write a unit test in `idct.rs`, `meets_ieee_1180`: the standard's procedure (10,000 blocks, ranges 256, 5 and 300, both signs) with peak error at most 1, mean square error at most 0.06 per coefficient and 0.02 overall, mean error at most 0.015 per coefficient and 0.0015 overall, and all-zero input giving all zeros. Write `intra_frames_have_their_markers` for `intra` and `grey`: frame `n` reads marker `n`.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video mpeg2 idct`. Expected: FAIL.
- [ ] **Step 3:** Implement slices, both intra VLC tables, both scans, linear and non-linear quantiser scales, loaded matrices, DC precision 8 to 11 bits, mismatch control, and the integer IDCT. `decode_frames` holds at most `2 * threads` decoded segments at once.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(video): decode MPEG-2 intra pictures`.

### Task 6: MPEG-2 motion, interlace and the FFmpeg comparison

**Files:**
- Create: `crates/dcmnorm-video/src/mpeg2/motion.rs`, `crates/dcmnorm-video/examples/video_frames.rs`, `scripts/video-reference.py`
- Modify: `mpeg2/decode.rs`, `tests/mpeg2_decode.rs`, `test/files/video/manifest.json`

**Interfaces:**
- Produces: `video_frames <clip> <codec> --planes <out>` writing each frame's planes one after another in display order; `scripts/video-reference.py [--codec mpeg2] [--update]`, which compares it with FFmpeg in the Task 1 image and, with `--update`, writes `decoded_sha256` (one hash per frame, over the planes) for clips that meet the bar.

- [ ] **Step 1:** Add tests: `every_frame_once_in_order` (all undamaged clips with markers, including `ipb_open` and `one_keyframe`); `single_frames_match_full_decode` (each frame decoded alone equals the same frame from the full decode); `thread_count_does_not_change_output` (rayon pools of 1 and 8); `frames_match_golden_hashes` (every clip with `decoded_sha256`).
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --test mpeg2_decode`. Expected: FAIL on clips with P and B pictures.
- [ ] **Step 3:** Implement P and B pictures, half-sample prediction, skipped macroblocks, field and frame prediction, field DCT, dual prime, 16x8 motion compensation and field picture pairs. Output of interlaced video is the woven frame.
- [ ] **Step 4:** Run `python3 scripts/video-reference.py --codec mpeg2 --update`. Expected: every undamaged clip at 50 dB PSNR or better on every plane of every frame, interlaced included. If one is below, fix the decoder; don't lower the bar.
- [ ] **Step 5:** Run the Step 2 command. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(video): decode all MPEG-2 Main Profile pictures, checked against FFmpeg`.

### Task 7: Damaged MPEG-2

**Files:**
- Modify: `crates/dcmnorm-video/src/mpeg2/{headers,decode}.rs`
- Create: `crates/dcmnorm-video/tests/damage.rs`

**Interfaces:**
- Consumes: `FrameStatus`, `decode_frames`.
- Produces: the rule later codecs follow. A bitstream error, a missing slice or a missing reference marks that frame `Damaged(reason)`, as is every frame predicted from it. Other frames stay `Good`.

- [ ] **Step 1:** Write tests:
  - `damage_stays_where_it_is`: `flipped` marks exactly the manifest's `damaged_frames`; every other frame equals `ipb_closed`'s.
  - `truncation_marks_the_cut_frame`: `truncated` gives good frames up to the cut and the cut frame is `Damaged`.
  - `trailing_padding_is_not_damage`: `ipb_closed` plus 1 zero byte, plus 4,096 zero bytes, and its `.ts` plus 10 null packets, decode with all frames `Good`.
  - `mutations_never_panic_or_hang`: 5,000 seeded mutations (byte changes, removed runs, duplicated runs) over all clips finish, each within 2 seconds.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --release --test damage`. Expected: FAIL.
- [ ] **Step 3:** Implement damage tracking per macroblock row and propagation through references.
- [ ] **Step 4:** Run it again. Expected: PASS, in under 60 seconds in total.
- [ ] **Step 5:** Commit: `feat(video): report damaged MPEG-2 frames instead of hiding them`.

### Task 8: MPEG-2 encoding

**Files:**
- Create: `crates/dcmnorm-video/src/mpeg2/encode.rs`, `tests/mpeg2_encode.rs`
- Modify: `crates/dcmnorm-video/src/bits.rs`, `scripts/video-reference.py`

**Interfaces:**
- Produces:

```rust
pub struct Mpeg2Config { pub width: u32, pub height: u32, pub frame_rate: Rational, pub quantiser: u8 } // 1..=31
pub fn mpeg2::nearest_frame_rate(fps: f64, max: Rational) -> Rational;
/// `frame(i)` may be called from several threads and in any order.
pub fn mpeg2::encode(config: &Mpeg2Config, frames: u32,
    frame: &(dyn Fn(u32) -> Result<Frame, VideoError> + Sync)) -> Result<Vec<u8>, VideoError>;
```

- [ ] **Step 1:** Write tests over the synthetic patterns decoded from the clips:
  - `decoder_reproduces_the_encoder`: our decoder's planes equal the encoder's reconstruction (exposed to tests through a `#[doc(hidden)]` function).
  - `quality`: at the default quantiser, luma PSNR against the source is at least 38 dB on every clip.
  - `threads_do_not_change_bytes`: pools of 1 and 8 give identical output.
  - `keyframe_every_second`: at 25 fps, every gap between keyframes is at most 25 frames, and GOPs are closed.
  - `small_and_odd_sizes`: 1x1, 17x33 and 355x287 encode and decode to the same size.
  - `rates`: `nearest_frame_rate(10.0, 30/1)` is 24000/1001, `(29.97, 30/1)` is 30000/1001, `(25.0, 25/1)` is 25/1.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --release --test mpeg2_encode`. Expected: FAIL.
- [ ] **Step 3:** Implement progressive I and P pictures, Main Profile, constant quantiser, half-sample motion search, closed GOPs encoded in parallel, the lowest level that fits, and a sequence display extension signalling BT.601. Choose the default quantiser as the largest that passes `quality`.
- [ ] **Step 4:** Run the tests, then extend the reference script to have FFmpeg decode our output. Expected: PASS, and 50 dB or better between FFmpeg's frames and ours.
- [ ] **Step 5:** Commit: `feat(video): encode MPEG-2`.

### Task 9: DICOM integration

**Files:**
- Create: `src/dicom_io/video.rs`, `src/dicom_io/video_tests.rs`
- Modify: `Cargo.toml` (feature `video-codec`, default), `src/dicom_io/{mod,mpeg,io,render}.rs`, `bindings/{node,python,java,wasm}/Cargo.toml`, `exec/dcmnorm/src/main.rs` (engine name and warning)

**Interfaces:**
- Consumes: everything above.
- Produces:

```rust
// video.rs, pub(crate) unless marked
fn video_codec_of(uid: &str) -> Option<VideoCodec>;               // includes the .1 fragmentable UIDs
struct DicomVideo<'a> { stream: Cow<'a, [u8]>, index: VideoIndex, incomplete: Option<String>, rows: u16, columns: u16, samples_per_pixel: u16 }
fn open(object: &DefaultDicomObject) -> Result<DicomVideo<'_>, String>;
fn decode_all(video: &DicomVideo) -> Result<(Vec<u8>, u32), String>;   // pixels, frame count; Err on a damaged frame or an incomplete track
fn decode_one(video: &DicomVideo, frame: u32) -> Result<Vec<u8>, String>;
fn check_label(uid: &str, width: u32, height: u32, samples: u16, fps: f64) -> Result<Rational, String>;
pub fn video_frame_count_note(object: &DefaultDicomObject) -> Option<String>;   // exported from dicom_io
```

`mpeg.rs` keeps `decode_mpeg_pixel_data`, `encode_mpeg_pixel_data` and `can_encode_video`. With `video-codec` on, `.100` and `.101` use `video.rs`; other video goes through `container::elementary_stream` and then the existing FFmpeg backend.

- [ ] **Step 1:** Write `video_tests.rs`. No test may skip for lack of FFmpeg.
  - `reads_every_mpeg2_clip`: each MPEG-2 DICOM in the manifest converts to Explicit VR Little Endian with the manifest's frame count, 8-bit, `RGB` or `MONOCHROME2`.
  - `mpeg2_round_trip_us_and_us2`: `us.dcm` (colour, one frame) and `us2.dcm` (grey, 22 frames) to `.100` and back keep frame count, size and SamplesPerPixel, at 35 dB or better.
  - `encoded_attributes`: colour gives `YBR_PARTIAL_420` and PlanarConfiguration 0; grey gives `MONOCHROME2` and no PlanarConfiguration; BitsAllocated 8, BitsStored 8, HighBit 7, PixelRepresentation 0; one fragment.
  - `fragmentable_reads`: the `.100` clip relabelled `.100.1` and split into three fragments reads the same.
  - `label_rules`: 720x480 at 30 and 720x576 at 25 are accepted for `.100`; 720x576 at 30, 1024x768, and 720x480 at 60 are refused, each message naming the broken rule and `1.2.840.10008.1.2.4.102`; `.101` accepts only 1280x720 and 1920x1080.
  - `ten_fps_keeps_its_timing`: a 10 fps grey cine encodes, and CineRate and FrameTime are unchanged after the round trip.
  - `stream_frame_count_wins`: a clip with NumberOfFrames 999 converts with the real count, and `video_frame_count_note` returns text naming 999 and the real count; a correct file returns `None`.
  - `truncated_file`: `render_dicom_frame` of frame 0 works; converting fails and the error contains the first damaged frame's number.
  - `one_frame_is_not_the_whole_video`: rendering one frame of `ipb_closed` decodes at most one segment, counted through a test-only counter.
- [ ] **Step 2:** Run `cargo test --release -p dcmnorm video`. Expected: FAIL.
- [ ] **Step 3:** Implement. Frame numbers in errors count from 0, like `--render-frame`. Wire `decode_one` into `try_decode_single_frame_object` in `render.rs`. Add the `.1` UIDs to `is_mpeg_transfer_syntax` and check each of its callers. `can_encode_transfer_syntax` and `--list-transfer-syntaxes` report `.100` and `.101` as `builtin`, fragmentable ones as decode only. The CLI prints `video_frame_count_note` as `warning: ...` on stderr when converting; bindings only get the corrected attribute. `raw_format` and the linked backend's codec lookup accept the `.1` UIDs too. In `mpeg.rs`, the old MPEG-2 FFmpeg tests move to the native path.
- [ ] **Step 4:** Run `cargo test --release --locked --workspace --exclude dcmnorm-node --exclude dcmnorm-python --exclude dcmnorm-java` once normally and once with `PATH` lacking `ffmpeg`. Expected: PASS both times.
- [ ] **Step 5:** Commit: `feat: MPEG-2 DICOM without FFmpeg`.

### Task 10: Bindings, WebAssembly, CI and docs

**Files:**
- Modify: `bindings/wasm/test/{smoke,texture-parity}.mjs`, `bindings/node/load-check.js`, `packaging/smoke_test.py`, `bindings/java/src/test/java/com/pohcee/dcmnorm/LoadCheck.java`, `.github/workflows/release.yml`, `docs/cli.md`, `docs/building.md`, `bindings/wasm/README.md`
- Create: `bindings/wasm/test/video-parity.mjs`

**Interfaces:**
- Consumes: `video-codec` enabled in every binding (Task 9).

- [ ] **Step 1:** Write `video-parity.mjs`: for every MPEG-2 DICOM clip, `renderFrame` of the first, middle and last frame returns identical bytes from wasm and the Node addon. Change `smoke.mjs` to expect `.100` and `.101` to decode and encode, and H.264 and HEVC still not to.
- [ ] **Step 2:** Build both as the `wasm-parity` job does, adding `video-codec` to the addon's features, and run the two tests. Fix anything that fails, then run `cargo build -p dcmnorm-wasm --target wasm32-unknown-unknown --profile wasm-release` before and after this branch and record the gzipped size change. Expected: identical bytes; size change reported.
- [ ] **Step 3:** In `release.yml`, run `video-parity.mjs` in `wasm-parity`, add `video-codec` to every explicit `--features` list, and add a `video-reference` job running `scripts/video-reference.py` when `crates/dcmnorm-video/**` or `test/files/video/**` changes. Keep `ffmpeg` installed in `test`: H.264 and HEVC still need it.
- [ ] **Step 4:** Update the docs: MPEG-2 is built in everywhere, its size and rate limits, what stays on FFmpeg for now. Update the load checks' comments, which say MPEG-2 proves FFmpeg is linked; change those checks to prove it by decoding `h264_small`, since the bindings still link FFmpeg.
- [ ] **Step 5:** Run `scripts/lint.sh`, `python3 scripts/check-versions.py`, `python3 scripts/check-plugin-text.py`, `packaging/publish-crates.sh --dry-run`. Expected: all pass.
- [ ] **Step 6:** Commit: `feat(wasm): MPEG-2 video; docs and CI for native video`.

## Done when

- Every test above passes with no FFmpeg on the machine.
- `scripts/video-reference.py` shows 50 dB or better for every undamaged clip, in both directions.
- The report states the wasm size change, MPEG-2 decode and encode speed next to FFmpeg's on the `hd` clip, and any clip that could not be sourced.
