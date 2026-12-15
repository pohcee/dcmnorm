//! Decodes a clip and writes its samples, for scripts/video-reference.py:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example video_frames -- CLIP CODEC --planes OUT
//! ```
//!
//! CODEC is `mpeg2`, `h264` or `hevc`, though the library refuses to decode the last two for now; the
//! container is found out. OUT gets every frame in display order, each as its planes one after
//! another without padding. `WIDTH HEIGHT FRAMES` goes to standard output, and one line per damaged
//! frame to standard error.

use std::error::Error;
use std::fs::{self, File};
use std::io::{BufWriter, Write};

use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{decode_frames, index, FrameStatus, Limits, Samples, VideoCodec, VideoError};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [clip, codec, flag, out] = &args[..] else {
        return Err("usage: video_frames CLIP CODEC --planes OUT".into());
    };
    if flag != "--planes" {
        return Err(format!("unknown option {flag}").into());
    }
    let codec = match codec.as_str() {
        "mpeg2" => VideoCodec::Mpeg2,
        "h264" => VideoCodec::H264,
        "hevc" => VideoCodec::Hevc,
        other => return Err(format!("unknown codec {other}").into()),
    };

    let data = fs::read(clip)?;
    let track = elementary_stream(&data, codec)?;
    if let Some(loss) = track.incomplete {
        eprintln!("incomplete: {loss}");
    }
    let index = index(&track.stream, codec, &Limits::default())?;
    let frames = index.frame_count();
    let mut out = BufWriter::new(File::create(out)?);
    decode_frames(&track.stream, &index, 0..frames, &mut |n, frame| {
        if let FrameStatus::Damaged(reason) = &frame.status {
            eprintln!("frame {n} is damaged: {reason}");
        }
        for plane in &frame.planes {
            let written = match &plane.samples {
                Samples::U8(samples) => out.write_all(samples),
                Samples::U16(samples) => samples
                    .iter()
                    .try_for_each(|sample| out.write_all(&sample.to_le_bytes())),
            };
            written.map_err(|e| VideoError::InvalidInput(format!("cannot write: {e}")))?;
        }
        Ok(())
    })?;
    out.flush()?;
    println!("{} {} {frames}", index.width, index.height);
    Ok(())
}
