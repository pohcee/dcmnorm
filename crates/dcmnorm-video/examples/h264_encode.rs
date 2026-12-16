//! Encodes raw frames to H.264, for scripts/video-h264-encode.py:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example h264_encode -- IN WIDTH HEIGHT RATE QUANTISER OUT [REBUILT]
//! ```
//!
//! IN holds 8-bit 4:2:0 frames, each as its planes one after another without padding. RATE is like
//! `30000/1001`; QUANTISER is 0 to 51, or - for the default one. OUT gets the stream, or a
//! movie if its name ends in .mp4 or .mov, and REBUILT the frames as the encoder rebuilds them, in the
//! format of IN. The time that encoding took goes to
//! standard output in milliseconds, and the level.

use std::error::Error;
use std::fs;
use std::time::Instant;

use dcmnorm_video::h264::encode::{H264Config, H264Encoder, Level, DEFAULT_QUANTISER};
use dcmnorm_video::movie::MovieFormat;
use dcmnorm_video::{ChromaFormat, ColorInfo, Frame, FrameStatus, Plane, Rational, Samples};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (input, width, height, rate, quantiser, out, rebuilt) = match &args[..] {
        [a, b, c, d, e, f] => (a, b, c, d, e, f, None),
        [a, b, c, d, e, f, g] => (a, b, c, d, e, f, Some(g)),
        _ => return Err("usage: h264_encode IN WIDTH HEIGHT RATE QUANTISER OUT [REBUILT]".into()),
    };
    let (width, height): (usize, usize) = (width.parse()?, height.parse()?);
    let (num, den) = rate.split_once('/').ok_or("RATE is like 25/1")?;
    let config = H264Config {
        width: u32::try_from(width)?,
        height: u32::try_from(height)?,
        frame_rate: Rational {
            num: num.parse()?,
            den: den.parse()?,
        },
        quantiser: match quantiser.as_str() {
            "-" => DEFAULT_QUANTISER,
            q => q.parse()?,
        },
        highest_level: Level::L6_2,
    };

    let data = fs::read(input)?;
    let half = (width.div_ceil(2), height.div_ceil(2));
    let sizes = [(width, height), half, half];
    let frame_len: usize = sizes.iter().map(|(w, h)| w * h).sum();
    if frame_len == 0 || data.len() % frame_len != 0 {
        return Err("IN does not hold whole frames of this size".into());
    }
    let frames: Vec<Frame> = data
        .chunks(frame_len)
        .map(|mut rest| {
            let planes = sizes.map(|(width, height)| {
                let (samples, after) = rest.split_at(width * height);
                rest = after;
                Plane {
                    width,
                    height,
                    samples: Samples::U8(samples.to_vec()),
                }
            });
            Frame {
                width,
                height,
                bit_depth: 8,
                chroma: ChromaFormat::Yuv420,
                color: ColorInfo::default(),
                planes: planes.into(),
                status: FrameStatus::Good,
            }
        })
        .collect();

    let start = Instant::now();
    let mut encoder = H264Encoder::new(&config)?;
    if rebuilt.is_some() {
        encoder = encoder.keeping_reconstruction();
    }
    for frame in &frames {
        encoder.add(frame)?;
    }
    let (video, pictures) = encoder.finish_with_reconstruction()?;
    let time = start.elapsed();
    let file = match out {
        o if o.ends_with(".mp4") => video.to_movie(MovieFormat::Mp4),
        o if o.ends_with(".mov") => video.to_movie(MovieFormat::Mov),
        _ => video.to_stream(),
    };
    fs::write(out, file)?;
    if let Some(rebuilt) = rebuilt {
        let mut samples = Vec::with_capacity(data.len());
        for plane in pictures.iter().flat_map(|picture| &picture.planes) {
            if let Samples::U8(plane) = &plane.samples {
                samples.extend_from_slice(plane);
            }
        }
        fs::write(rebuilt, samples)?;
    }
    println!("{:.1} {}", time.as_secs_f64() * 1000.0, video.level());
    Ok(())
}
