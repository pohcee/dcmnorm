# Native video codecs: replacing FFmpeg

Status: approved 2026-12-15. "(call)" marks a decision made while writing this down, not one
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
- Pixel data is treated as a bare stream, read and written. PS3.5 requires H.264 and HEVC
  (8.2.7 onwards) to be in an MPEG-TS or MP4 container, and leaves MPEG-2's unconstrained, so
  conformant files probably don't read today and the ones we write aren't conformant.
- Releases compile FFmpeg from source (Linux, macOS) or through vcpkg (Windows).

## Goals

1. Decode MPEG-2 (`.100`, `.101`), H.264 (`.102` to `.106`) and HEVC (`.107`, `.108`) on every
   target, including wasm32, whether the stream is bare or in MPEG-TS, MPEG-PS or MP4.
2. Encode MPEG-2 and H.264 DICOM, and H.264 in MP4/MOV, on every target.
3. The same input gives the same bytes on every platform.
4. The viewer opens and plays video instances and saves movies, locally: any multi-frame image at a
   chosen frame rate, or a volume rendering turning about an axis. The owner asked for both exports.
5. Use the fact that the whole video is at hand (in the browser or on disk): index it up front and
   work on its parts in parallel. The owner asked for this.
6. FFmpeg is gone from features, dependencies, build scripts, workflows, images, packages, docs.

## Non-goals

- Encoding HEVC. The CLI loses this conversion; it fails with a clear "not supported" message.
- Audio. Video DICOM audio, if present, is ignored, as today.
- Importing `.mp4`/`.mov` files as DICOM. Nothing does this today; tests wrap clips themselves.
- Live or progressive streaming: the complete stream is always available.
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
publishing setup (call). It knows nothing about DICOM: video bytes and planar frames in and out.
No `unsafe` (`#![forbid(unsafe_code)]`), no C, no platform-specific code paths.

| Module | Origin |
|---|---|
| `h264::decode` | Fork of `rust_h264` 0.6.1 (MIT OR Apache-2.0) |
| `hevc::decode` | Fork of `rust_h265` 0.4.1 (MIT OR Apache-2.0) |
| `mpeg2::{decode, encode}` | Ours |
| `h264::encode` | Ours |
| `container` | Ours: MPEG-TS, MPEG-PS and MP4 video-track readers, MP4/MOV writer |
| `color` | Ours: YUV to and from RGB and grey, chroma scaling |

`rusty_h264-encoder` (BSD-2-Clause) and `filmcraft-mpeg2v` (MIT OR Apache-2.0) may be studied.
The crate README credits every project forked or studied, and their licence texts ship with the
crate.

**Forks.** Remove the hand-written SIMD and the unsafe code; keep compiler-vectorised code. Remove
what DICOM's profiles cannot contain where that simplifies the code, but keep interlaced H.264
(field pictures and MBAFF), which the standard allows. Record every change in the README.

**Interface.** All decoders share one interface, built around having the whole video:

1. *Index.* Detect the container by content, find the video track, and scan without decoding:
   access units (offset, length), display order, keyframes, dimensions, frame count.
2. *Segments.* The index splits the video at points where decoding can start cleanly (IDR or closed
   GOP; an open GOP's leading pictures are assigned so that none is lost or decoded wrongly).
3. *Decode a segment*, or one frame of it, independently of every other segment. Pictures that the
   wanted frame doesn't depend on are skipped.

A frame has planes, cropped dimensions, bit depth, chroma format, colour description and a status:
good, or damaged with a reason. Frame dimensions are checked against a limit before allocation.

**Arithmetic.** Integer only wherever a value affects pixels or encoded bytes, so all targets
agree. For MPEG-2 this means an integer IDCT meeting IEEE 1180 accuracy.

**Parallelism.** Segments run in parallel: on threads natively, across the existing decode worker
pool in the viewer. Output is identical whatever the thread count. A video with a single keyframe
can't be split and decodes in order; native builds may also thread inside a segment.

**Damage.** Forked decoders conceal errors; ours must report them. Reading one good frame works even
if another is damaged. Anything converting or exporting a whole video fails, naming the first
damaged frame. The viewer shows the good frames and says which are damaged (call).

**Frame count.** The stream's own count wins over NumberOfFrames. Conversion corrects the attribute
and warns (call).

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

Both choose keyframes first, then encode the segments between them in parallel. Keyframe choice
never depends on the thread count, so neither does the output. The MP4 index is written before the
video data, so movies start playing without being read to the end.

**What each may be labelled as (call).** FFmpeg's output is labelled today without checking the
standard's rules. We check them:

| Target | Rule (PS3.5) | Pixel data |
|---|---|---|
| `.100` | Up to 720x480 at 30 fps or 720x576 at 25 fps; grey or colour | Bare stream |
| `.101` | Exactly 1280x720 or 1920x1080; grey or colour | Bare stream |
| `.102`, `.104` | H.264 level 4.1 / 4.2; colour only | MP4 |
| `.103`, `.105`, `.106` | Decode only: Blu-ray structure and 3D/stereo are not what we produce | |
| `.107`, `.108` | Decode only | |

A refusal says which rule was broken and, when one exists, which target would work. Movies pick
whatever H.264 level the video needs. `--list-transfer-syntaxes` and `can_encode_transfer_syntax`
report exactly this table. When the source frame rate isn't one MPEG-2 can signal, `.100` signals
the nearest allowed rate and the DICOM timing attributes keep the real one (call). `.101` refuses
it (owner's decision): PS3.5 8.2.6 says Cine Rate and Frame Time shall be consistent with table 8-2.
A recorded rate passes when it is a table rate as it is written: a CineRate rounded to its
digits, a FrameTime (or the mean of a FrameTimeVector) rounded or cut off at its last digit that
is not 0 (never finer than 0.0001 ms; digits after the ninth are cut off). The mean is that of the
values above 0: the first increment of a vector is always 0 and is left out.
All recorded rates must fit the one rate that is signalled; a file with no recorded rate is
signalled at 25. Where they contradict each other, the refusal says to correct them first or to use
lossless HTJ2K, not H.264, whose stream would contradict one of them too.

**Grey images to H.264 (owner's decision).** The standard allows only three-sample colour
there. Grey frames are converted, so the result looks the same but is no longer grey data that can
be windowed. `.100` keeps grey as grey.

Encoded DICOM gets the attributes the standard requires for video (PhotometricInterpretation
`YBR_PARTIAL_420` or `MONOCHROME2`, PlanarConfiguration, frame timing), and decoding sets them back
(call).

### Changes in dcmnorm

- `mpeg.rs` keeps its public functions and calls the new crate. Both FFmpeg backends go.
- A new function renders frames to movie bytes in memory, streaming frames through the encoder.
  `write_dicom_video`, the turntable movie and every `renderMovie` use it. Temp files go.
- The function is built on a movie writer that takes one RGB frame at a time, so callers that draw
  their own frames (the CLI turntable, the viewer's volume rendering) use the same encoder.
- `--vr-turntable` gains a choice of axis: screen-vertical, as today and by default, or
  screen-horizontal (call). The default framing fits the volume at every angle for either axis.
- Rendering one frame decodes only what that frame needs, and keeps only that frame. Converting a whole video still holds it in memory, as today.
- The Fragmentable variants (`.100.1` to `.106.1`) become readable: the joining code exists, but these
  UIDs must be added to `is_mpeg_transfer_syntax` and its callers (call). They are not written.
- Engine names: `video_engine_name_for` returns `builtin`.
- Video support is a default feature, `video-codec`, enabled in every binding. After stage 6,
  `ffmpeg-codec` and `ffmpeg-codec-linked` stay as aliases that enable `video-codec`, so downstream
  `--no-default-features` builds keep video (call).

### Bindings

Node, Python and Java keep their signatures. WebAssembly gains `DicomInstance.renderMovie(options)`
returning `{ mimeType, data }` like Node's, plus the two operations the viewer needs: index a
video, and decode a segment (or one frame) to RGBA8 or grey. It also gets the movie writer, for
frames the viewer draws itself.

Every binding has a function that returns the note the CLI prints when a video's NumberOfFrames is
not the number of frames it holds, or nothing (owner's decision).

### Viewer

- The frame index describes a video as one stream plus its access units, instead of one byte span
  per frame.
- Segments are decode jobs for the existing worker pool, the shown frame's segment first and then
  outward, like frames today. Seeking, reverse playback and looping need nothing special.
- Videos that fit the existing frame-stack limits are decoded whole and use that path unchanged.
  Longer ones keep a bounded window of segments around the current frame, held as compact 4:2:0
  where that helps, so length doesn't decide memory use.
- If decoding can't keep up, playback drops displayed frames rather than slowing down or stalling
  the page.
- The local source gains the `movie` capability, so Save Movie works without a server, for every
  multi-frame image and not only for videos.
- Save Movie asks for the frame rate. It starts at the file's own rate, or the viewer's current
  cine rate if the file has none (call).
- In a 3D viewport Save Movie exports a full turn of the volume, starting from the current view with
  the current preset, window, crop and zoom. It asks for the axis (screen-vertical or
  screen-horizontal), the seconds for one turn and the frame rate (call). The frames come from the
  viewer's own renderer, so the movie looks like the screen. They may therefore differ slightly
  between graphics cards; goal 3 covers the encoding of given frames.
- An export shows progress, can be cancelled, and leaves the viewport as it was.
- If video adds more than 25% to the gzipped wasm, it goes into a second module loaded when a video
  is first opened (call).

## Proving it

FFmpeg is a test reference only, on developer machines and in one CI job. Ordinary tests don't need
it.

**Test set, committed under `test/files/video/`** (the owner asked for it to be persisted):

- *Synthetic clips* made by a committed script: moving patterns, ultrasound-like and endoscopy-like
  motion, frame-number markers that prove order. Encoded with FFmpeg to cover each format, bare and
  in each container, B-frames, open and closed GOPs, interlaced, a single keyframe, odd sizes, grey,
  10-bit HEVC, several slices, and damaged or truncated copies.
- *Real clips* that are freely licensed for redistribution, cut short, medical where we can find
  them. Source and licence are recorded beside each file.
- Both are wrapped as DICOM by the script, following the standard, with checksums of every decoded
  frame. No patient data. At most 15 MB in total (call; `test/files` is 47 MB today).

Conformance streams are downloaded by a script with pinned checksums, not committed, since their
redistribution terms aren't clear.

| Part | Passes when |
|---|---|
| H.264, HEVC decode | Planes are bit-exact on the public conformance streams for the supported profiles, and against FFmpeg on generated streams |
| MPEG-2 decode | IDCT meets IEEE 1180; at least 50 dB PSNR against FFmpeg on generated streams, interlaced included |
| Colour | At least 40 dB PSNR against FFmpeg's RGB |
| Encoders | Our decoder reproduces the encoder's reconstruction exactly. FFmpeg does too for H.264; for MPEG-2, whose IDCT isn't exact by definition, within 50 dB PSNR or better |
| H.264 size | At most 2x x264's default at equal PSNR, on ultrasound-like and endoscopy-like clips |
| Movies | FFmpeg, Chrome and Firefox play the MP4 and MOV |
| Viewer exports | A multi-frame saved at a chosen rate has every frame, in order, at that rate. A volume turn has the asked number of frames, ends one step before its start so that it loops, and turns about the chosen axis |
| Containers | Every clip decodes to the same frames bare, in MPEG-TS, MPEG-PS and MP4 where valid |
| Robustness | Truncated and mutated input gives errors or frames marked damaged, never a panic, a hang or an unmarked bad frame that FFmpeg would flag |
| Same bytes everywhere | The wasm parity job covers video decode and encode; one thread and many give the same output |
| Viewer speed | 1024x768 H.264 at 30 fps plays in real time in Chrome; 1080p at 30 fps is the target on 4 or more cores, measured and reported |

## Order of work

Each stage is mergeable on its own. A native codec becomes the default in the stage where it passes
its bar, with no switch back; formats not yet replaced keep using FFmpeg until theirs lands.

1. Crate, test set, colour, container readers, MPEG-2 decode and encode.
2. H.264 decode.
3. H.264 encode, the MP4/MOV movie writer, all movie paths, the turntable's axis, `renderMovie` in
   every binding.
4. HEVC decode.
5. WebAssembly video operations and the viewer: playback, and Save Movie for multi-frame images and
   volume turns.
6. Remove FFmpeg once every bar above passes on the committed test set: HEVC encoding,
   dependencies, `build.rs` links, vcpkg action, `portable-cc` and `macos-link.py` if nothing else needs them, release jobs and their "links FFmpeg" checks, Dockerfiles, the
   packages' `ffmpeg` dependency, install scripts, docs, READMEs. The plugin and skill text changes
   in both identical copies and must pass `check-plugin-text.py`.

If a fork or encoder misses its bar, stop and bring it to the owner with the measurements.

## Risks

- **Speed in the browser.** No hand-written SIMD, and videos with one keyframe use one worker. Fallback: the existing
  `--simd` wasm build, whose output must be identical.
- **No real video DICOM files.** Wrapped clips follow the standard, but real devices may not. Files
  that fail later become new test cases.
- **Upstream fixes.** Fixes to the forked crates have to be carried over by hand.
- **Codec patents.** H.264 and HEVC have patent pools. Today the bindings ship FFmpeg's decoders,
  while the CLI uses the user's own FFmpeg. After this, every package ships H.264 and HEVC
  decoders and an H.264 encoder. An open-source licence doesn't grant these patent rights. MPEG-2's
  patents have expired nearly everywhere. H.264 and HEVC are separate build features
  (`video-h264`, `video-hevc`, both under `video-codec`), so either can be left out of a published
  package without code changes (call). Whether published packages include HEVC is the owner's
  decision, needed before the release that contains stage 4.
- **Publishing.** `dcmnorm-video` needs the one-time crates.io setup in `packaging/README.md`
  before the release that includes it.

## Left to the builder

Module layout, encoder search strategy and quality constant, thread strategy, the size of the
viewer's frame window, the exact shape of the stream index, and test clip selection.
