# Sources of the video test clips

Synthetic clips are made by `make_clips.py` (see `make.sh`): numpy patterns, encoded by FFmpeg in
the Docker image (two clips by our own writer, see the end), then wrapped as DICOM. The image is
pinned: the base image by digest, the packages from the Debian archive as of 2026-11-23 (FFmpeg
7.1.5, x264 0.164, x265 4.1), so the same bytes come out whenever it is built. They contain no patient data and carry no licence
restriction.

## Real clips

### `mpeg2/real_us_phantom.m2v` (and `.dcm`)

- Source: "Imaging video taken on a COVID-19 lung ultrasound phantom.webm", Wikimedia Commons,
  https://commons.wikimedia.org/wiki/File:Imaging_video_taken_on_a_COVID-19_lung_ultrasound_phantom.webm
  (original file at https://doi.org/10.5518/1485, "image47.webm" of the Research Data Leeds dataset)
- Author: James R. McLaughlan, Lewis Howell and Nicola Ingram, University of Leeds
- Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0 , as stated on the file's Commons page.
- Content: a 2 s ultrasound scan of a lung phantom (no person). The scanner's overlay shows only a
  date, probe and preset text; frames were looked at before adding.
- Changes (as CC BY requires us to say): scaled from 958x460 VP8 to 640x308, re-encoded as
  MPEG-2 Main Profile at Main Level, 30 fps, 60 frames, closed GOP 12 with two B pictures:

      ffmpeg -threads 1 -fflags +bitexact -i src.webm -frames:v 60 \
        -vf scale=640:308:flags=bicubic+bitexact -r 30 -c:v mpeg2video -qscale:v 4 -g 12 -bf 2 \
        -sc_threshold 1000000000 -flags:v +bitexact+cgop -profile:v 4 -level:v 8 \
        -pix_fmt yuv420p -f mpeg2video mpeg2/real_us_phantom.m2v

  The untouched download (SHA-1 4d2ea944ed4d6797ca0e3baad1524d6c02c823ed) is not committed.
- The `.dcm` wrapper is synthetic (SYNTHETIC^VIDEO); the clip is not clinical data.

## Interlaced field pictures

`mpeg2/interlaced_field.m2v` and `mpeg2/interlaced_field_modes.m2v` (and their `.dcm`) are synthetic
too, but not encoded by FFmpeg, which cannot write field pictures, 16x8 motion compensation or
dual prime; no freely licensed real or conformance stream was found. `mpeg2_writer.py`, a small
test-only encoder written from ISO/IEC 13818-2, codes the `endoscopy` pattern by the table
`FIELD_PLAN` in `make_clips.py`:

- `interlaced_field`: 352x288, 20 frames in three GOPs (closed, open, and closed with leading B
  pictures), with frame pictures, field pictures of both orders, I and P fields sharing a frame, P
  and B fields. The writer picks each macroblock's cheapest prediction. Frame markers as usual.
- `interlaced_field_modes`: the same plan at 96x64, with random macroblock modes, vectors and
  quantiser matrices, to reach every kind of prediction. No frame markers.

The writer knows which pictures it meant; `make_clips.py` writes a clip only if FFmpeg decodes it
without complaint to those pictures (within IDCT rounding).

## H.264 and HEVC

`h264/*` (except `h264_small`, made earlier) and `hevc/*` are synthetic too: the patterns of
`make_clips.py` through libx264 (libx265 for HEVC), one thread, bitexact, 352x288 at 25 fps and 36
frames unless the row says otherwise. Each row lists what the stream must hold (`expect`) and the
script reads it back from the stream's headers, so no clip silently loses the feature it is for.

- `h264_cabac`, `h264_cavlc`, `h264_open_gop`, `h264_one_keyframe`, `h264_intra`, `h264_slices`,
  `h264_weighted` (a fade with explicit weights in P and implicit in B), `h264_mbaff`, `h264_hd`
  (1920x1080 coded as 1088 lines, cropped), `h264_full_range_709` (full range and BT.709 signalled
  in the VUI, samples as made) and the `.ts` and `.mp4` versions of `h264_open_gop` (encoded again
  into the container, as FFmpeg cannot timestamp a raw stream with open GOPs).
- `h264_grey` (4:0:0) and `h264_422_10bit` (4:2:2, 10 bits) are wrapped as transfer syntax `.102`
  with the attributes of that syntax (8 bits, YBR_PARTIAL_420, or MONOCHROME2): mislabelled on
  purpose, not valid DICOM.
  `h264_grey` is full range (FFmpeg's `gray` format is, and x264 signals it), the
  others apart from `h264_full_range_709` limited range.
- Damaged: `h264_truncated` (`h264_cabac` cut at 60%), `h264_flipped` (three bytes changed in one
  non-reference B picture), `h264_lost_slice` (the second slice of one non-reference B picture of
  `h264_slices`) and `h264_lost_reference` (one P picture of `h264_cabac` removed). `damaged_frames`
  are output positions: the picture hurt, and every picture whose reference lists hold a damaged
  one, worked out from the clean stream by `h264_structure.py`. FFmpeg's output is no evidence of
  what is sound, it hides damage; it only has to equal the clean decode at every frame not listed.
- `decoded_sha256` of H.264 and HEVC clips: see `make_clips.py`'s docstring (FFmpeg's frames; 16-bit
  little-endian samples above 8 bits; luma only for 4:0:0; null for a damaged frame).
- FFmpeg cannot write field pictures (PAFF). The only streams with them here are the `jm_field_*` of
  the next section. The JVT conformance streams of `scripts/video-conformance.py` (downloaded, never
  committed) cover field coding in full.
- `hevc/hevc_small.mp4` (64x64, 5 frames) only proves that FFmpeg is linked into the test binaries.
- `hevc_main`, `hevc_main10` (`.108`, 10 bits), `hevc_open_gop` (one IDR picture, then CRA pictures
  with leading RASL pictures), `hevc_one_keyframe`, `hevc_slices` (four slices, and a substream for
  each row of blocks), `hevc_hd` (1920x1080 coded as 1088 lines, cropped), `hevc_full_range_709`
  (full range and BT.709 signalled in the VUI, samples as made).
- Damaged: `hevc_truncated` (`hevc_main` cut at 60%) and `hevc_lost_reference` (one P picture of
  `hevc_main` removed). `damaged_frames` as for H.264, worked out by `hevc_structure.py`.

### `h264/upstream/`

- Source: the `testdata` folder of rust_h264, https://github.com/roticv/rust_h264 , commit
  64363352b2796624da4d86b7b4ee3ff2ba9f69e7 (version 0.6.1)
- Author: roticv and contributors
- Licence: MIT OR Apache-2.0, as the repository's; the texts are
  `crates/dcmnorm-video/LICENSE-rust_h264-MIT` and `LICENSE-rust_h264-APACHE`.
- Content: small synthetic patterns, no real pictures. Not in `manifest.json`, not wrapped as DICOM;
  `crates/dcmnorm-video/tests/h264_upstream.rs` reads them and has the hashes of the pictures, which
  are FFmpeg's.
  - `jm_*`: made with JM, the reference encoder: field pictures (`jm_field_*`), long-term
    references, explicit weights in B slices, I_PCM, picture order count types 1 and 2.
    `jm_field_crop` is upstream's `crop_field.h264`.
  - `unsupported_*`: 4:4:4, 9 bits and lossless, which we refuse.
  - `fuzz/`: damaged streams that once made upstream's decoder panic. Those that upstream has with
    length prefixes are converted to start codes here. One of 120 kB
    (`bug15_cabac_ipcm_frame_overrun`) is left out.

### `hevc/upstream/`

- Source: the `testdata` folder of rust_h265, https://github.com/roticv/rust_h265 , commit
  f582ce89d110491b159a093c82a27400a0ce08e0 (version 0.4.1)
- Author: roticv and contributors
- Licence: MIT OR Apache-2.0, as the repository's; the texts are
  `crates/dcmnorm-video/LICENSE-rust_h265-MIT` and `LICENSE-rust_h265-APACHE`.
- Content: small synthetic patterns, no real pictures. Not in `manifest.json`, not wrapped as DICOM;
  `crates/dcmnorm-video/tests/hevc_upstream.rs` reads them and has the hashes of the pictures, which
  are FFmpeg's, or the reference encoder's for the range extensions (`rext_*`). File names are
  upstream's.
  - made with x265, HM (the reference encoder, `*_hm_*`) and Kvazaar, each for a tool or two. The
    larger ones of upstream's are left out, and those that the others cover.
  - `unsupported_*`: 4:2:2, which we refuse.
  - `fuzz/`: damaged streams that once made upstream's decoder panic, hang or run out of memory:
    the files, and the byte arrays of its unit tests. Those that upstream has with length prefixes
    are converted to start codes here.

## Our own H.264 encoder

- `encoder/*.h264`: streams that `dcmnorm-video` made of the patterns in
  `crates/dcmnorm-video/tests/h264_encode.rs` (synthetic, no real pictures). That test makes them
  again and compares. Not in `manifest.json`.
- `encoder/decoded.sha256`: hashes of the frames that FFmpeg 7.1 decodes from them, checked again by
  `scripts/video-h264-encode.py`. Nothing here came out of our own decoder.
