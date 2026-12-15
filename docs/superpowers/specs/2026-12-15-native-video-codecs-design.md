# Native video codecs: replacing FFmpeg

Status: draft, awaiting approval. "(call)" marks a decision made while writing this down, not one
the project owner stated.

## Intent

dcmnorm uses FFmpeg for a narrow job: reading frames out of video DICOM files, writing video DICOM
files, and writing `.mp4`/`.mov` movies. Replace it with Rust code we own, so that:

- nothing needs FFmpeg, neither the command at run time nor the library at build time;
- video works the same in the CLIs, the Node, Python and Java bindings, and WebAssembly, including
  the browser viewer.

## Today

- Video decode and encode: `src/dicom_io/mpeg.rs`, with two backends: the `ffmpeg` command
  (default, the CLIs) and linked FFmpeg (`ffmpeg-codec` / `ffmpeg-codec-linked`, the native
  bindings). The linked one encodes MPEG-2 only.
- Movies: `write_dicom_video` (`src/dicom_io/render.rs`) and, separately, `write_frames_as_movie`
  for `--vr-turntable` (`exec/dcmnorm/src/main.rs`). Both always run the `ffmpeg` command with
  libx264, so the bindings' `renderMovie` needs it too, through a temp file.
- WebAssembly has no video. The viewer refuses it (`LOCAL_UNSUPPORTED_VIDEO`,
  `VIDEO_TRANSFER_SYNTAXES` in `viewer/src/core/decode/wasm-source.js`), and its local source has
  no `movie` capability, so Save Movie is hidden.
- Releases compile FFmpeg from source (Linux, macOS) or through vcpkg (Windows).

## Goals

1. Decode MPEG-2 (`.100`, `.101`), H.264 (`.102` to `.106`) and HEVC (`.107`, `.108`) on every
   target, including wasm32.
2. Encode MPEG-2 and H.264 DICOM, and H.264 in MP4/MOV, on every target.
3. The same input gives the same bytes on every platform.
4. The viewer opens and plays video instances and can save movies, locally.
5. FFmpeg is gone from features, dependencies, build scripts, workflows, images, packages, docs.

## Non-goals

- Encoding HEVC. The CLI loses this conversion; it fails with a clear "not supported" message.
- Audio. Video DICOM audio, if present, is ignored, as today.
- Importing `.mp4`/`.mov` files. Nothing does this today.
- Matching x264 on compression, or FFmpeg's hand-written assembly on speed.
- Hardware or browser (WebCodecs) decoding: pixels would differ between machines.
- MVC's second view in stereo `.106`: the base view is decoded, as FFmpeg does.

## Anti-goals

- Wrong pixels without an error. A stream using a tool we don't support is refused by name.
- A panic, a hang or unbounded memory from a damaged file. In WebAssembly a panic takes the
  worker down.
- Labelling a file with a transfer syntax its stream doesn't meet.

## Approaches considered

| | Trade-off |
|---|---|
| A. Write everything fresh | Cleanest fit, most work, highest risk of subtle decoder errors |
| **B. Fork the H.264 and HEVC decoders, write the rest (chosen)** | We own everything and start from decoders whose authors report passing the conformance suites |
| C. Depend on the published crates | Least code to own, but relies on projects first published in 2026 |

The owner chose B. It follows `dcmnorm-jpeg` and `dcmnorm-jpegls`, both derived from open crates
and then owned.

## Design

### One crate: `crates/dcmnorm-video`

One crate rather than one per codec, because each new crates.io name needs its own one-time
publishing setup (call). It knows nothing about DICOM: elementary streams and planar frames in and
out. No `unsafe` (`#![forbid(unsafe_code)]`), no C, no platform-specific code paths.

| Module | Origin |
|---|---|
| `h264::decode` | Fork of `rust_h264` 0.6.1 (MIT OR Apache-2.0) |
| `hevc::decode` | Fork of `rust_h265` 0.4.1 (MIT OR Apache-2.0) |
| `mpeg2::{decode, encode}` | Ours |
| `h264::encode` | Ours |
| `mp4` | Ours: MP4 and MOV writer |
| `color` | Ours: YUV to and from RGB and grey, chroma scaling |

`rusty_h264-encoder` (BSD-2-Clause) and `filmcraft-mpeg2v` (MIT OR Apache-2.0) may be studied.
The crate README credits every project forked or studied, and their licence texts ship with the
crate.

**Forks.** Remove the hand-written SIMD and the unsafe code; keep compiler-vectorised code. Remove
what DICOM's profiles cannot contain where that simplifies the code, but keep interlaced H.264
(field pictures and MBAFF), which the standard allows. Record every change in the README.

**Interface.** All decoders share one streaming interface: push elementary stream bytes, take
frames in display order, flush, reset. A frame has planes, dimensions after cropping, bit depth,
chroma format and colour description. An index function scans a stream without decoding it and
returns the access units (offset, length), the random-access points and display order. A limit on
frame dimensions is checked before anything is allocated.

**Arithmetic.** Integer only wherever a value affects pixels or encoded bytes, so all targets
agree. For MPEG-2 this means an integer IDCT meeting IEEE 1180 accuracy.

**Threads.** Native builds may use threads if the output is identical. wasm32 is single-threaded.

### Colour

- Decoding uses the matrix and range signalled in the stream; unspecified means BT.601 limited
  range, which is what happens today.
- Encoding writes BT.601 limited range 4:2:0, as today, and now signals it in the stream and in
  the MP4 `colr` box so players don't guess (call).
- Decoded output stays 8-bit RGB, or grey when SamplesPerPixel is 1. HEVC Main 10 is converted to
  8 bits, and BitsAllocated, BitsStored and HighBit are set to match (call).
- If the stream's size differs from Rows x Columns, frames are scaled to Rows x Columns, as today.

### Encoders

**H.264:** progressive I and P frames, CABAC, quarter-pel motion, in-loop deblocking, constant
quality, a keyframe at least every second. No B-frames. Odd sizes are padded to even for movies,
as today, and use stream cropping in DICOM.

**MPEG-2:** progressive I and P frames, Main Profile, a keyframe at least every second.

**What each may be labelled as (call).** FFmpeg's output is labelled today without checking
limits. We check them:

| Target | Rule |
|---|---|
| `.100`, `.101` | Must fit Main Level / High Level and an MPEG-2 frame rate |
| `.102`, `.104` | Must fit H.264 level 4.1 / 4.2 |
| `.103`, `.105`, `.106` | Decode only: Blu-ray structure and 3D/stereo video are not what we produce |
| `.107`, `.108` | Decode only |

A refusal says which limit was exceeded and, when one exists, which target would work. MP4 output
picks whatever H.264 level the video needs. `--list-transfer-syntaxes` and
`can_encode_transfer_syntax` report exactly this table.

Encoded DICOM gets the attributes the standard requires for video (PhotometricInterpretation
`YBR_PARTIAL_420`, PlanarConfiguration, frame timing), and decoding sets them back (call).

### Changes in dcmnorm

- `mpeg.rs` keeps its public functions and calls the new crate. Both FFmpeg backends go.
- A new function renders frames to movie bytes in memory, streaming frames through the encoder.
  `write_dicom_video`, the turntable movie and every `renderMovie` use it. Temp files go.
- Rendering one frame decodes only from the nearest random-access point and keeps only that frame.
  Converting a whole video still holds it in memory, as today.
- The Fragmentable variants (`.100.1` to `.106.1`) become readable: fragments are joined, which the
  code already does (call). They are not written.
- Engine names: `video_engine_name_for` returns `builtin`.
- Video support is a default feature, `video-codec`, enabled in every binding. `ffmpeg-codec` and
  `ffmpeg-codec-linked` stay as empty aliases so downstream builds don't break, as was done for
  `jpeg2000-openjpeg-encode` (call).

### Bindings

Node, Python and Java keep their signatures. WebAssembly gains `DicomInstance.renderMovie(options)`
returning `{ mimeType, data }` like Node's, and a stateful `VideoDecoder`: built from pixel facts,
fed stream bytes, giving RGBA8 or grey frames by index.

### Viewer

- The frame index describes a video as one stream plus its access units, instead of one byte span
  per frame.
- A decode worker owns a video's decoder for as long as it is shown. Seeking restarts from the
  previous keyframe; playback decodes forward.
- Videos that fit the existing frame-stack limits use that path unchanged. Longer ones keep a
  bounded window of decoded frames around the current one, so length doesn't decide memory use.
- If decoding can't keep up, playback drops displayed frames rather than slowing down or stalling
  the page.
- The local source gains the `movie` capability, so Save Movie works.
- If video adds more than 25% to the gzipped wasm, it goes into a second module loaded when a video
  is first opened (call).

## Proving it

FFmpeg is a test reference only, on developer machines and in one CI job. Ordinary tests don't need
it: small streams we generate with it are committed with checksums of their decoded frames.

| Part | Passes when |
|---|---|
| H.264, HEVC decode | Planes are bit-exact on the public conformance streams for the supported profiles, and against FFmpeg on generated streams |
| MPEG-2 decode | IDCT meets IEEE 1180; at least 50 dB PSNR against FFmpeg on generated streams, interlaced included |
| Colour | At least 40 dB PSNR against FFmpeg's RGB |
| Encoders | FFmpeg and our own decoder both decode the output to exactly the encoder's reconstruction |
| H.264 size | At most 2x x264's default at equal PSNR, on ultrasound-like and endoscopy-like clips |
| Movies | FFmpeg, Chrome and Firefox play the MP4 and MOV |
| Robustness | Truncated and mutated streams give errors or partial frames, never a panic or hang |
| Same bytes everywhere | The wasm parity job covers video decode and encode |
| Viewer speed | 1024x768 H.264 at 30 fps plays in real time in Chrome; 1080p is measured and reported |

Conformance streams are downloaded by a script with pinned checksums, not committed.

There are no real video DICOM files in the repository. Generated streams and the conformance suites
stand in, and real files should be tested before FFmpeg is removed.

## Order of work

FFmpeg stays usable until the last stage, and each stage is mergeable on its own.

1. Crate, colour, MPEG-2 decode and encode, test harness.
2. H.264 decode.
3. H.264 encode, MP4/MOV, all movie paths, `renderMovie` in every binding.
4. HEVC decode.
5. WebAssembly `VideoDecoder` and the viewer.
6. Remove FFmpeg: dependencies, `build.rs` links, vcpkg action, `portable-cc` and `macos-link.py`
   if nothing else needs them, release jobs and their "links FFmpeg" checks, Dockerfiles, the
   packages' `ffmpeg` dependency, install scripts, docs, READMEs. The plugin and skill text changes
   in both identical copies and must pass `check-plugin-text.py`.

If a fork or encoder misses its bar, stop and bring it to the owner with the measurements.

## Risks

- **H.264 speed in the browser.** No hand-written SIMD, one thread. Fallback: the existing
  `--simd` wasm build, whose output must be identical.
- **Upstream fixes.** Fixes to the forked crates have to be carried over by hand.
- **Codec patents.** H.264 and HEVC have patent pools. Today the bindings ship FFmpeg's decoders,
  while the CLI uses the user's own FFmpeg. After this, every package ships H.264 and HEVC
  decoders and an H.264 encoder. That is a licensing question for the owner, not a technical one.
- **Publishing.** `dcmnorm-video` needs the one-time crates.io setup in `packaging/README.md`
  before the release that includes it.

## Left to the builder

Module layout, encoder search strategy and quality constant, thread strategy, the size of the
viewer's frame window, the exact shape of the stream index, and test clip selection.
