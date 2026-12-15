# dcmnorm-video

Pure-Rust, `#![forbid(unsafe_code)]` MPEG-2 video for `dcmnorm`: the same code reads and writes it
on the command line, in the language bindings and in WebAssembly, with no FFmpeg. The crate knows
nothing about DICOM.

It holds:

- an MPEG-2 decoder (Main Profile, 4:2:0) and encoder. There is no other codec today: H.264 and
  HEVC are refused as unsupported.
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

Licensed under MIT OR Apache-2.0.
