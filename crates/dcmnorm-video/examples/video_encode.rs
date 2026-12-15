//! Encodes raw frames to MPEG-2, for scripts/video-reference.py:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example video_encode -- IN WIDTH HEIGHT RATE QUANTISER OUT REBUILT
//! ```
//!
//! IN holds 8-bit 4:2:0 frames, each as its planes one after another without padding. RATE is like
//! `30000/1001`; QUANTISER is 1 to 31, or 0 for the default one. OUT gets the stream, and REBUILT the
//! frames as the encoder rebuilds them, in the format of IN. The time that encoding took goes to
//! standard output, in milliseconds.

use std::error::Error;
use std::fs;
use std::time::Instant;

use dcmnorm_video::mpeg2::{encode, encode_with_reconstruction, Mpeg2Config, DEFAULT_QUANTISER};
use dcmnorm_video::{ChromaFormat, ColorInfo, Frame, FrameStatus, Plane, Rational, Samples};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [input, width, height, rate, quantiser, out, rebuilt] = &args[..] else {
        return Err("usage: video_encode IN WIDTH HEIGHT RATE QUANTISER OUT REBUILT".into());
    };
    let (width, height): (usize, usize) = (width.parse()?, height.parse()?);
    let (num, den) = rate.split_once('/').ok_or("RATE is like 25/1")?;
    let quantiser = match quantiser.parse()? {
        0 => DEFAULT_QUANTISER,
        q => q,
    };
    let config = Mpeg2Config {
        width: u32::try_from(width)?,
        height: u32::try_from(height)?,
        frame_rate: Rational {
            num: num.parse()?,
            den: den.parse()?,
        },
        quantiser,
    };

    let data = fs::read(input)?;
    let half = (width.div_ceil(2), height.div_ceil(2));
    let sizes = [(width, height), half, half];
    let frame_len = sizes
        .iter()
        .try_fold(0usize, |sum, (w, h)| sum.checked_add(w.checked_mul(*h)?))
        .ok_or("the frames are too large")?;
    if frame_len == 0 || data.len() % frame_len != 0 {
        return Err("IN does not hold whole frames of this size".into());
    }
    let frames = u32::try_from(data.len() / frame_len)?;
    let frame = |n: u32| {
        let mut rest = &data[n as usize * frame_len..];
        let planes = sizes.map(|(width, height)| {
            let (samples, after) = rest.split_at(width * height);
            rest = after;
            Plane {
                width,
                height,
                samples: Samples::U8(samples.to_vec()),
            }
        });
        Ok(Frame {
            width,
            height,
            bit_depth: 8,
            chroma: ChromaFormat::Yuv420,
            color: ColorInfo::default(),
            planes: planes.into(),
            status: FrameStatus::Good,
        })
    };

    let start = Instant::now();
    let stream = encode(&config, frames, &frame)?;
    let time = start.elapsed();
    let (again, pictures) = encode_with_reconstruction(&config, frames, &frame)?;
    if again != stream {
        return Err("encoding twice gives different streams".into());
    }
    fs::write(out, stream)?;
    let mut samples = Vec::with_capacity(data.len());
    for plane in pictures.iter().flat_map(|picture| &picture.planes) {
        if let Samples::U8(plane) = &plane.samples {
            samples.extend_from_slice(plane);
        }
    }
    fs::write(rebuilt, samples)?;
    println!("{:.1}", time.as_secs_f64() * 1000.0);
    Ok(())
}
