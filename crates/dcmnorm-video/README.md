# dcmnorm-video

Pure-Rust, `#![forbid(unsafe_code)]` video for `dcmnorm`: the same code reads and writes it on the
command line, in the language bindings and in WebAssembly. The crate knows nothing about DICOM.

It holds:

- an MPEG-2 decoder (Main Profile, 4:2:0) and encoder.
- an H.264 decoder (see below; Cargo feature `video-h264`, on by default).
- an H.264 encoder (High profile, 8-bit 4:2:0, constant quality), behind the same feature, and
  `movie::MovieWriter`, which makes an MP4 or QuickTime file of frames that the caller draws.
- an HEVC decoder (see below; Cargo feature `video-hevc`, on by default).
- readers that take an MPEG-2, H.264 or HEVC stream out of an MPEG transport stream, a program
  stream or an MP4 file.
- the conversion between decoded YCbCr frames and 8-bit RGB or grey.

All pixel arithmetic is integer, so output is identical on every target.

This is a part of `dcmnorm`, published because the `dcmnorm` crate depends on it. Its API is dcmnorm's internals, not
a stable interface of its own, and may change in any release.

```rust
use dcmnorm_video::mpeg2::{encode, Mpeg2Config, DEFAULT_QUANTISER};
use dcmnorm_video::{
    container, decode_frames, from_rgb8, index, to_rgb8, FrameStatus, Limits, Rational, VideoCodec,
    VideoError,
};

fn main() -> Result<(), VideoError> {
    let (width, height) = (64, 48);
    let config = Mpeg2Config {
        width: 64,
        height: 48,
        frame_rate: Rational { num: 25, den: 1 },
        quantiser: DEFAULT_QUANTISER,
    };
    // Three frames of one colour each.
    let file = encode(&config, 3, &|n| {
        from_rgb8(&[[200, 80, 40][n as usize]; 64 * 48 * 3], width, height)
    })?;

    let track = container::elementary_stream(&file, VideoCodec::Mpeg2)?;
    let video = index(&track.stream, VideoCodec::Mpeg2, &Limits::default())?;
    assert_eq!(video.frame_count(), 3);
    decode_frames(&track.stream, &video, 0..3, &mut |number, frame| {
        // Damage is no error here: such a frame says so.
        assert_eq!(frame.status, FrameStatus::Good);
        let rgb = to_rgb8(&frame, width, height)?;
        println!("frame {number}: {} bytes", rgb.len());
        Ok(())
    })?;
    Ok(())
}
```

## The H.264 decoder

`src/h264/decode` is the core of [rust_h264](https://github.com/roticv/rust_h264) 0.6.1 by roticv
(commit 64363352b2796624da4d86b7b4ee3ff2ba9f69e7), MIT OR Apache-2.0. Its licence texts are in
`LICENSE-rust_h264-MIT` and `LICENSE-rust_h264-APACHE`. Our thanks: most of the decoding is that
work.

It decodes 8 and 10 bits; 4:0:0, 4:2:0 and 4:2:2; CAVLC and CABAC; I, P and B slices; frame and
field pictures and MBAFF. It refuses, as unsupported, 4:4:4, other bit depths, lossless transform
bypass, SP and SI slices and slice groups. Arbitrary slice order and data partitioning aren't
handled either; `index` recognises and refuses them. Of an MVC stream it decodes the base view.

Taken: the parsers of NAL units, parameter sets, SEI and slice headers, CAVLC, prediction,
residuals, deblocking and the picture buffer, but for the parts named below, with the unit tests
that need no files.

Written again here from the text of ITU-T H.264: the arithmetic decoder of CABAC and the parsing of
its syntax elements, and parts of the neighbour derivation, motion vector prediction, weighted
prediction, residuals, intra prediction and deblocking.

Left out:

- motion compensation with SIMD (x86, NEON and `core::simd`). What remains is upstream's scalar
  code, which gives the same samples.
- all `unsafe` code, with frame threading and the locks between pictures in progress: a finished
  picture is a plain `Arc` of its planes and motion.
- the support for `no_std`, every Cargo feature, profiling, SHA-256, the AVCC parser (our container
  readers make Annex B), and `Decoder` and `OrderedDecoder`. `index` finds the pictures and their
  display order before anything is decoded, and `src/h264/segment.rs` decodes them by that.
- SEI messages other than recovery points, and what only printed or described a stream.

Changed:

- `Frame` is called `Picture`, and the modules are private to this crate.
- slices are decoded straight into the picture, which was copied for each of them, and counted with
  32 bits instead of 16.
- a reference picture that is missing is a missing entry of the lists. Upstream put a neighbouring
  picture in its place, and filled up short lists. Which entries the blocks of a picture use is
  recorded, so that the picture can be marked if one of them is missing or damaged.
- pictures share their planes, so that one without samples of its own takes memory only for its
  motion, about 290 bytes for each macroblock.
- a picture is an intra picture, for temporal direct prediction behind it, if all its slices are;
  upstream looked at the last one.
- an error in a slice ends that slice, and its macroblocks before the error stay.
- a slice that runs into the macroblocks of another one, and a reference index past the end of its
  list, are errors.
- a slice must end where its data does. Data left over, data that ends too soon, a missing stop bit
  behind CABAC data, alignment bits that aren't ones, and macroblocks past the end of the picture
  are errors. Only behind the last slice of the stream may be anything, if the picture is complete.
- intra prediction from samples that aren't there is an error, and so are an intra or chroma mode,
  a reference index, a motion vector difference, a coefficient or a quantiser step outside the
  range of the standard. Upstream read on with a value that was clipped or a guess, and one such
  loop had no end but that of the data.
- motion compensation of a field macroblock reads the lines of its field where they are. It copied
  the whole field for each block. A map of available macroblocks that was made anew for each one is
  gone, too.
- the deblocking of a whole picture is one function, where upstream had one per range of rows.
- the picture buffer's order counts and held references can be read and put back, so that decoding
  can start at a keyframe that is no IDR picture.
- the picture buffer knows that there may be references it has not seen: behind a start in the
  middle of a stream and behind a gap. Where those may stand in a list, its entries are missing
  ones, and so are the lists of B pictures while a picture is held that the stream left out. A
  command for a picture that isn't there shows another loss then. If nothing is missing it is passed
  over, as upstream did.
- an IDR picture leaves nothing of what was before it in the picture buffer. One that claims to be
  no reference, which only damage makes, has no marking syntax.
- a command that drops one field of a frame keeps the other.
- the lists of modifications and marking commands in a slice header have the length limits of the
  standard, and differences of order counts saturate.
- a damaged stream can't make the picture buffer hold more references than the sequence parameter
  set allows.
- a parameter set that ends before its last field is refused.
- the SEI parser reads recovery points, and its lengths can't overflow.

What it decodes of an undamaged stream is unchanged. `scripts/video-conformance.py` in the repository compares it with the
reference output of the JVT conformance streams, byte for byte.

## The HEVC decoder

`src/hevc/decode` is the core of [rust_h265](https://github.com/roticv/rust_h265) 0.4.1 by roticv
(commit f582ce89d110491b159a093c82a27400a0ce08e0), MIT OR Apache-2.0. Its licence texts are in
`LICENSE-rust_h265-MIT` and `LICENSE-rust_h265-APACHE`. Our thanks here too: the design of the
decoder and many of its parts are that work.

Written again here from the text of ITU-T H.265: CABAC and the syntax elements, the coding tree,
scaling lists, residuals and inverse transforms, the derivation of QP, motion vectors and intra
modes, angular and DC prediction, picture order counts and reference picture sets, the boundary
strengths, deblocking and sample adaptive offset.

It decodes 4:2:0 and 4:4:4 at 8 to 12 bits: Main, Main 10, Main Still Picture, and the range
extensions' tools. It refuses, as unsupported, monochrome, 4:2:2, separate colour planes, more than
12 bits and screen content coding. Of a stream with several layers it decodes the base layer.

Taken: the parsers of NAL units and parameter sets and most of the slice headers', the interpolation
of inter prediction, planar prediction, the picture buffer and the output order of C.5.2, with their
unit tests that need no encoded pictures. Upstream has no SIMD of its own; it leaves that to the
compiler, and so do we.

Left out:

- threads (wavefront, frame and filter threads) with all `unsafe` code and the locks between
  pictures in progress: a finished picture is a plain `Arc` of its planes and motion.
- the hvcC parser (our container readers make Annex B) and the parser of video parameter sets, of
  which we read the clock tick only.

Changed:

- `Frame` is called `Picture`, and the modules are private to this crate.
- the loop filters run over the whole picture once it is decoded.
- damage shows. A picture says when slices of it are missing or damaged, or when it is predicted
  from a picture that is missing or damaged; upstream shows grey there without a word. Reading past
  the end of a header or of slice data is an error, as are data that is left when a slice or a
  substream ends, vectors and coefficients out of range, slices that contradict each other, and a
  dependent slice segment without the one before it.
- a picture that is no reference any more can't become one again, and an end of the stream ends the
  sequence, too.
- the caller's `Limits` hold instead of upstream's fixed ones.
- `src/hevc/segment.rs` drives it picture by picture through the index, which says what belongs to a
  picture and where it is shown. Every frame is decoded from the start of its own segment, also when
  the whole stream is. So what a frame looks like, and whether it is damaged, doesn't depend on what
  else is asked for. `VideoIndex::cut` takes a segment out with its parameter sets, and never needs
  more than that.
- what goes from one picture to the next is in a module of its own, `sequence.rs`, which the index
  uses, too. The usability information of a sequence parameter set is read, not skipped.
- motion vectors further apart than 16 bits can say count as far apart when the deblocking filter
  compares them. Upstream's difference wraps around.

What it decodes of a sound stream is otherwise unchanged. `index` also refuses fields coded as
pictures, and luma and chroma of different bit depths: the decoder has no trouble with them, but a
`Frame` can't say so. `scripts/video-conformance-hevc.py` in the repository
compares it with the checksums of the JCT-VC conformance streams.

Leading pictures (RASL) of a keyframe that starts the stream, or a spliced part of it, are predicted
from pictures that aren't there. As the standard says, and as FFmpeg does, they are not shown, and
`index` doesn't count them: a file whose number of frames includes them has more than the index.

## Writing movies

```rust
use dcmnorm_video::movie::{MovieFormat, MovieWriter};
use dcmnorm_video::{Rational, VideoError};

fn main() -> Result<(), VideoError> {
    let rate = Rational::frame_rate(29.97).unwrap();
    let mut movie = MovieWriter::new(64, 48, rate, MovieFormat::Mp4)?;
    for n in 0..30 {
        movie.add_rgb(&[8 * n; 64 * 48 * 3])?;
    }
    let file = movie.finish()?;
    println!("{} bytes", file.len());
    Ok(())
}
```

The encoder was written for this crate from the standard (ITU-T H.264); it shares only tables with
the decoder. It writes progressive I and P frames with CABAC, one reference frame, quarter-sample
motion, both transforms and the deblocking filter, and a keyframe at least every second. The same
frames give the same bytes on every target and with any number of threads. The level follows from
the size, the frame rate and the bits used. H.264 can only show even sizes in 4:2:0, so an odd one
is padded by repeating the last column or row.

## Licence

Licensed under MIT OR Apache-2.0.
