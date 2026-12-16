# Native Video, Stage 2 (H.264 Decoding) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** dcmnorm reads H.264 video DICOM (`.102` to `.106`) with its own Rust code on every target, WebAssembly included, and reports damage instead of hiding it.

**Architecture:** The decoder core of `rust_h264` 0.6.1 is forked into `dcmnorm-video` as `h264::decode`, without its SIMD, unsafe code, threading and streaming API. A new `h264` index lists pictures, display order and clean starting points using the fork's own header parsing, so the existing segment planner and parallel decoding work unchanged. `src/dicom_io` then sends H.264 decoding to it; H.264 encoding and HEVC stay with FFmpeg.

**Tech Stack:** Rust 2021, rayon (native only); Docker and FFmpeg for clips and comparison only.

**Spec:** `docs/superpowers/specs/2026-12-15-native-video-codecs-design.md`

## What was measured first

120 frames, High profile, one thread, this machine. Output of every native run is byte-identical to FFmpeg's.

| ms per frame | 1024x768 | 1920x1080 |
|---|---|---|
| FFmpeg | 3.5 | 6.1 |
| Upstream with SIMD | 5.4 | 11.4 |
| Upstream without SIMD | 5.9 | 12.5 |
| Upstream without SIMD, wasm32 | 8.0 | 16.8 |

So one WebAssembly thread is already faster than the 33 ms per frame that the viewer's target needs at 1080p.

## Global Constraints

- `crates/dcmnorm-video`: `#![forbid(unsafe_code)]`, no C, no platform-specific code paths, no DICOM types. Integer arithmetic only wherever a value affects pixels.
- One thread and many, native and wasm32, give identical output.
- Nothing may panic, hang or allocate unboundedly on damaged input. Frame dimensions are checked against `Limits` before allocation.
- A stream using an unsupported tool is refused by name (`Unsupported`). Damaged frames are marked, never silently concealed.
- `FrameStatus::Good` keeps its documented meaning: the frame's data is complete and obeys the standard, and so does that of every frame it is predicted from.
- H.264 decoding is bit-exact: equal to FFmpeg on our clips and to the published output of the JVT conformance streams for the supported profiles.
- Supported: 8 and 10 bit; 4:0:0, 4:2:0, 4:2:2; CAVLC and CABAC; I, P, B; frame, field and MBAFF coding. Refused by name: 4:4:4, other depths, lossless transform bypass, SP/SI slices, slice groups, arbitrary slice order, data partitioning. MVC's second view is ignored.
- `test/files/video/` stays at or under 15 MB across all stages; after this stage at most 8 MB. No patient data.
- Ordinary `cargo test` needs no FFmpeg, Docker or network. Conformance streams are downloaded by a script with pinned SHA-256 checksums and never committed.
- Upstream is MIT OR Apache-2.0. Its copyright notice and licence texts ship with the crate, and the crate README records every change of substance.
- `python3 scripts/check-versions.py` and `scripts/lint.sh` pass before each commit. Commit messages follow `type(scope): text`.

## Review Focus

1. Several slices per picture, some lost: the picture is `Damaged`, not half grey and `Good`. Test in Task 5.
2. A video whose only IDR is the first picture, with later recovery points (open GOPs): every frame comes out once, in order, equal to a straight decode. Test in Tasks 3 and 4.
3. Picture order counts that start over at an IDR or after memory management operation 5: display order stays right across the join. Test in Task 3.
4. A cropped stream (1920x1088 coded, 1080 shown), in fields too: exact size and offset. Test in Task 4.
5. A video with one frame wanted from the middle: only what it depends on is decoded. Test in Task 4 and, through DICOM, Task 6.

## File Structure

| File | Responsibility |
|---|---|
| `crates/dcmnorm-video/src/h264/mod.rs` | `index`, `SegmentDecoder` (the two entry points `lib.rs` uses) |
| `.../src/h264/index.rs` | NAL units to pictures, display order, starting points |
| `.../src/h264/decode/*.rs` | The fork, upstream's file names kept so fixes can be carried over |
| `crates/dcmnorm-video/tests/h264_{index,decode,damage}.rs` | Tests on the clips |
| `test/files/video/h264/*`, `hevc/hevc_small.dcm` | New clips |
| `scripts/video-conformance.py` | Download, check and decode the JVT streams |
| `src/dicom_io/{mpeg,video}.rs` | Dispatch: H.264 decode native |

---

### Task 1: H.264 clips

**Files:**
- Modify: `test/files/video/{Dockerfile,make_clips.py,check_clips.py,manifest.json}`
- Create: `test/files/video/h264/*`, `test/files/video/hevc/hevc_small.dcm`

**Interfaces:**
- Produces: manifest entries as in stage 1, with `bit_depth` and `chroma` (`"400"`, `"420"`, `"422"`) added to every entry, and `decoded_sha256` filled from FFmpeg for H.264, since decoding is exact there (one hash per frame over its planes; `null` for damaged frames).

- [ ] **Step 1:** Pin the Dockerfile's base image by digest and the Debian packages through a dated `snapshot.debian.org` source. Existing clips must come out byte-identical; if they don't, keep the committed files and record why.
- [ ] **Step 2:** Make `check_clips.py` also check PhotometricInterpretation, PlanarConfiguration, and that a clip with damaged frames lists fewer damaged frames than frames. Expected: PASS on today's clips.
- [ ] **Step 3:** Add these clips (352x288, 25 fps, 36 frames, libx264, `.102` unless stated). Append rows; a row's place is its seed.

| Name | Covers |
|---|---|
| `h264_cabac`, `h264_cavlc` | High profile with 8x8 transform and B-pyramid; Main-style CAVLC |
| `h264_open_gop` | `open-gop=1`, one IDR, several recovery points |
| `h264_one_keyframe` | A single IDR |
| `h264_intra` | Every picture an IDR |
| `h264_slices` | Four slices per picture |
| `h264_weighted` | A fade with weighted P and B prediction |
| `h264_mbaff` | Interlaced, MBAFF |
| `h264_grey`, `h264_422_10bit` | 4:0:0; 4:2:2 at 10 bits (mislabelled on purpose; not valid DICOM) |
| `h264_hd` | 1920x1080, 10 frames: cropping from 1088 lines |
| `h264_full_range_709` | Signalled full range and BT.709 |
| `h264_open_gop` again as `.ts` and `.mp4` | Containers |
| `h264_truncated`, `h264_flipped`, `h264_lost_slice`, `h264_lost_reference` | Cut at 60%; three bytes changed in one B picture; one slice of `h264_slices` removed; one P picture removed from `h264_cabac` |

- [ ] **Step 4:** Add `hevc_small` (64x64, 5 frames, `.107`, MP4). It replaces `h264_small` as the proof that FFmpeg is linked (Task 7).
- [ ] **Step 5:** FFmpeg can't write field pictures (PAFF). Take one from a source whose licence allows redistribution; if none is found, say so in `SOURCES.md` and rely on the conformance streams of Task 2.
- [ ] **Step 6:** Run `test/files/video/make.sh && test/files/video/make.sh check`. Expected: PASS, at most 8 MB.
- [ ] **Step 7:** Commit: `test(video): H.264 clips`.

### Task 2: Fork the decoder

**Files:**
- Create: `crates/dcmnorm-video/src/h264/{mod.rs,decode/*.rs}`, `crates/dcmnorm-video/LICENSE-rust_h264-MIT`, `LICENSE-rust_h264-APACHE`, `scripts/video-conformance.py`
- Modify: `crates/dcmnorm-video/{Cargo.toml,README.md,src/lib.rs}`

**Interfaces:**
- Produces, inside the crate only: `h264::decode::Decoder` with `new() -> Self`, `decode_nal(&mut self, nal: &NalUnit) -> Result<Option<Picture>, DecodeError>`, `flush(&mut self) -> Option<Picture>`. Tasks 3 and 4 replace its streaming behaviour. `Picture` holds upstream `Frame`'s fields.
- Produces: feature `video-h264` in `dcmnorm-video`, on by default. Without it, H.264 is `Unsupported`.

Source: `https://static.crates.io/crates/rust_h264/rust_h264-0.6.1.crate`, SHA-256 `49a852e1544c48fba7d072620420c602f195092e3774655584ef5e4e6fd056a9`.

- [ ] **Step 1:** Commit the upstream files used, unchanged except for module paths, so the next commit shows our changes: `feat(video): import rust_h264 0.6.1`. This commit may be unbuildable if it isn't wired into `lib.rs`; say so in its message.
- [ ] **Step 2:** Write `scripts/video-conformance.py`. It downloads the JVT streams for the supported profiles from `https://www.itu.int/wftp3/av-arch/jvt-site/draft_conformance/` (`AVCv1`, `FRExt`, `Professional_profiles`, and the base views of `MVC`) into a directory given as an argument, checks pinned SHA-256 sums, decodes each with an example binary and compares with the reference output in the archive, byte for byte. It prints passed, failed and refused, each refusal with its reason, and fails if a stream outside an explicit list of refusals doesn't pass. Reference files that are known to be wrong are compared with FFmpeg instead and listed as such.
- [ ] **Step 3:** Remove: `simd/{x86,neon,portable}.rs`, `threading.rs`, `picture_sync.rs` (a finished picture is a plain `Arc` of its planes), `once.rs`, `profile.rs`, `sha256.rs`, `OrderedDecoder`, the AVCC parser (the container reader already gives Annex B), `no_std` support and every Cargo feature. Keep upstream's unit tests that need no files outside the crate.
- [ ] **Step 4:** Run `cargo test -p dcmnorm-video` and the conformance script. Expected: PASS; at least the 199 of 204 vectors upstream claims, the rest refused for slice groups, arbitrary slice order or SP/SI.
- [ ] **Step 5:** Measure one thread on a 1920x1080 High clip against the table above. The bar: at most 15% slower than "without SIMD". Report the number.
- [ ] **Step 6:** README: credit, what was taken, what was changed. Commit: `feat(video): H.264 decoder without SIMD, threads or unsafe code`.

### Task 3: Index

**Files:**
- Create: `crates/dcmnorm-video/src/h264/index.rs`, `crates/dcmnorm-video/tests/h264_index.rs`
- Modify: `crates/dcmnorm-video/src/{lib.rs,segment.rs,h264/mod.rs}`

**Interfaces:**
- Consumes: `segment::plan(&[AccessUnit]) -> Vec<Segment>`; the fork's `parse_sps`, `parse_pps`, `parse_slice_header`, `Dpb::compute_poc`.
- Produces: `h264::index(stream: &[u8], limits: &Limits) -> Result<VideoIndex, VideoError>`, called by `index()` for `VideoCodec::H264`. `VideoIndex.headers` becomes an enum per codec; for H.264 it holds the parameter sets with their offsets, and per starting point the order count and `frame_num` state needed to decode from there.
- Produces: `VideoIndex` gains `pub bit_depth: u8` and `pub chroma: ChromaFormat`; `batch_len` uses them instead of assuming 8-bit 4:2:0.

Rules:
- A new picture starts where 7.4.1.2.4 says, comparing slice headers, not where `first_mb_in_slice` is 0. Two fields of a frame are one unit. Redundant slices belong to their primary picture. NAL types 14, 15 and 20 are skipped.
- Display order is the order count within a period; an IDR or memory management operation 5 starts a new period.
- A keyframe is an IDR, or a picture of I slices only with a recovery point message that has `recovery_frame_cnt` 0 and `exact_match_flag` 1. Any other I picture is not one, because later pictures may still use earlier references.
- A parameter set that changes between pictures is looked up as of the picture's position. A change of size, depth or chroma format inside the stream is `Unsupported` and named.

- [ ] **Step 1:** Write the tests: for every H.264 clip, frame count, size, rate, colour, depth, and marker order match the manifest; `h264_open_gop` has more than one segment and `h264_one_keyframe` exactly one; crafted streams for order counts of types 0, 1 and 2, operation 5 in the middle, a second SPS with the same id, a truncated last NAL unit, and 4:4:4, which is refused by name; a claimed size beyond `Limits` gives `TooLarge`.
- [ ] **Step 2:** Run `cargo test -p dcmnorm-video --test h264_index`. Expected: FAIL, "H.264 indexing".
- [ ] **Step 3:** Implement. Reword `AccessUnit.keyframe`'s comment for both codecs.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(video): index H.264 streams`.

### Task 4: Segments and frames

**Files:**
- Create: `crates/dcmnorm-video/tests/h264_decode.rs`
- Modify: `crates/dcmnorm-video/src/h264/{mod.rs,decode/decoder.rs,decode/dpb.rs}`, `crates/dcmnorm-video/src/lib.rs`, `scripts/video-reference.py`

**Interfaces:**
- Produces: `h264::SegmentDecoder::new(stream, index, segment, wanted)`, an iterator of `Result<(u32, Frame), VideoError>` in display order, the same shape as `mpeg2::SegmentDecoder`. `segment_frames` returns an enum or boxed iterator over both.
- Frames: `Grey` for 4:0:0 (no invented chroma planes), `Samples::U16` above 8 bits, colour from the VUI with the spec's default when unspecified.

Rules:
- The decoder takes one access unit at a time from the index. It no longer guesses picture boundaries, clones the picture before each slice, or pads reference lists with neighbours.
- A reference that isn't there is an explicit missing entry. A block that uses one makes the picture depend on missing data; merely listing it doesn't.
- A segment that starts at a recovery point and then uses a missing reference in one of its own frames was mislabelled by the encoder: decode it again from the nearest IDR before it.
- Pictures that no wanted frame can depend on (`nal_ref_idc` 0 and not wanted) are skipped. Decoding stops after the last wanted frame.

- [ ] **Step 1:** Write the tests: every undamaged clip's frames match `decoded_sha256`; segments joined equal a straight decode; each single frame alone equals the same frame from a full decode; 1 and 8 threads are identical; the 1080p crop; a recovery point with a false promise (craft it by adding the message to an ordinary I picture of `h264_one_keyframe`-style content); a count of decoded pictures for one frame in the middle.
- [ ] **Step 2:** Run. Expected: FAIL, "H.264 decoding".
- [ ] **Step 3:** Implement, and add `h264` to `CODECS` in `video-reference.py` with equality as its bar instead of 50 dB.
- [ ] **Step 4:** Run the tests, `scripts/video-reference.py --codec h264` and `scripts/video-conformance.py`. Expected: PASS, no conformance stream lost since Task 2.
- [ ] **Step 5:** Commit: `feat(video): decode H.264 by segment`.

### Task 5: Damaged H.264

**Files:**
- Create: `crates/dcmnorm-video/tests/h264_damage.rs`
- Modify: `crates/dcmnorm-video/src/h264/decode/*.rs`, `crates/dcmnorm-video/src/frame.rs`

Rules. A picture is `Damaged`, with a reason that names the cause, when:
- a slice doesn't parse or decode, or ends before or after its data does;
- a macroblock belongs to no slice, or to two;
- a field of a frame that starts with a field is missing;
- a block predicts from a missing or damaged picture;
- `frame_num` jumps where the SPS doesn't allow gaps, for the pictures that use what is missing.

Decoding goes on after damage, and frames that don't depend on it stay `Good`.

- [ ] **Step 1:** Write the tests: each damaged clip marks exactly its manifest's frames; a lost non-reference picture damages nothing else; zero padding, filler data and an end-of-stream unit at the end damage nothing; every truncation length of one small clip, and 20,000 seeded random mutations over the small clips, give frames or errors without a panic, in bounded time and memory; every frame that differs from the original and is marked `Good` is counted and printed, with none allowed for a removed slice or a removed reference picture.
- [ ] **Step 2:** Run. Expected: FAIL on the marks.
- [ ] **Step 3:** Implement. Extend the `FrameStatus` documentation with what H.264 can and can't notice.
- [ ] **Step 4:** Run the tests, conformance and reference scripts. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(video): report damaged H.264 frames`.

### Task 6: DICOM integration

**Files:**
- Modify: `Cargo.toml` (feature `video-h264`, on with `video-codec`), `src/dicom_io/{mpeg,video,consistency}.rs`, `src/dicom_io/video_tests.rs`, `exec/dcmnorm/tests/video.rs`

**Interfaces:**
- Produces: `is_native_video(uid)` is split into `decodes_natively(uid)` (`.100` to `.106` and their fragmentable forms) and `encodes_natively(uid)` (`.100`, `.101`). `video_engine_name_for` follows decoding.

- [ ] **Step 1:** Write the tests: every H.264 clip converts to native frames with no `ffmpeg` on `PATH`; rendering one frame from the middle decodes one segment; 10-bit and 4:2:2 become 8-bit RGB; `.106` and `.102.1` read; NumberOfFrames too high or low is corrected with a note; damaged clips fail a conversion naming the first bad frame and still render a good one; H.264 encoded by FFmpeg reads back; `--check-dicom-logic` reports a wrong frame count and an unreadable stream for `.102` to `.106` as it does for `.100`, from the index alone.
- [ ] **Step 2:** Run. Expected: FAIL without `ffmpeg`.
- [ ] **Step 3:** Implement. H.264 decoding no longer reaches either FFmpeg backend when `video-h264` is on; encoding is untouched.
- [ ] **Step 4:** Run the workspace suite on a machine without FFmpeg, and the FFmpeg tests in the container. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: read H.264 video without FFmpeg`.

### Task 7: Bindings, WebAssembly, CI and docs

**Files:**
- Modify: `bindings/*/Cargo.toml` (pass `video-h264` on), `bindings/*/README.md`, the load checks and smoke tests that use `h264_small`, `bindings/wasm/test/{smoke,video-parity}.mjs`, `packaging/smoke_test.py`, `.github/workflows/release.yml`, `docs/*.md`, crate README

- [ ] **Step 1:** Move every check that proves FFmpeg is linked from `h264_small` to `hevc_small`, and see each fail on a build without FFmpeg.
- [ ] **Step 2:** `videoFrameCountNote` counts H.264 from the index: drop "decoded in full" and "not in WebAssembly" from its documentation for H.264, keep both for HEVC. WebAssembly's smoke test asserts the note for `h264_small` with a wrong count.
- [ ] **Step 3:** Add the H.264 clips to the WebAssembly parity test. Report the gzipped size; above 25% growth since before stage 1 (2,637,207 bytes), stop and report, since the spec then wants a second module.
- [ ] **Step 4:** Docs: what still needs FFmpeg is H.264 encoding, HEVC and movie files. The plugin and skill text must pass `scripts/check-plugin-text.py`, with both `SKILL.md` copies identical.
- [ ] **Step 5:** Run each binding's suite as its README says. Commit: `feat: H.264 reading in every binding, WebAssembly included`.
