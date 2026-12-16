//! Decodes a bare H.264 stream and writes its samples, for scripts/video-conformance.py:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example h264_planes -- STREAM OUT
//! cargo run --release -p dcmnorm-video --example h264_planes -- --index STREAM
//! ```
//!
//! OUT gets every frame in display order, each as its planes one after another without padding.
//! Without OUT it decodes only, and prints the time per frame.
//!
//! `--index` checks that decoding each segment on its own gives the same frames as decoding from
//! start to end, also when the stream claims a recovery point at every picture. It prints how many
//! pictures and segments there are.
//!
//! A stream with a tool that we do not support ends with exit status 3 and the reason on standard
//! error, any other failure with 1; a damaged frame is one.

use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufWriter, Write};
use std::process::ExitCode;
use std::time::Instant;

use dcmnorm_video::h264::index_with_all_states;
use dcmnorm_video::{
    decode_frames, index, ChromaFormat, Frame, FrameStatus, Limits, Samples, VideoCodec,
    VideoError, VideoIndex,
};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match &args[..] {
        [option, stream] if option == "--index" => check_index(stream),
        [stream] => decode(stream, None),
        [stream, out] => decode(stream, Some(out)),
        _ => {
            eprintln!("usage: h264_planes STREAM [OUT] | --index STREAM");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(match error {
                VideoError::Unsupported(_) => 3,
                _ => 1,
            })
        }
    }
}

/// Reads and indexes a stream.
fn open(path: &str) -> Result<(Vec<u8>, VideoIndex), VideoError> {
    let data = fs::read(path).map_err(failed)?;
    let ix = index(&data, VideoCodec::H264, &Limits::default())?;
    Ok((data, ix))
}

fn failed(error: std::io::Error) -> VideoError {
    VideoError::InvalidInput(error.to_string())
}

/// The frame, if it is a good one: the streams of the conformance suite have no damage.
fn good(n: u32, frame: Frame) -> Result<Frame, VideoError> {
    match frame.status {
        FrameStatus::Good => Ok(frame),
        FrameStatus::Damaged(reason) => Err(VideoError::Damaged {
            frame: Some(n),
            reason,
        }),
    }
}

fn check_index(path: &str) -> Result<(), VideoError> {
    let hash = |n, frame: Frame| {
        let mut hasher = DefaultHasher::new();
        for plane in good(n, frame)?.planes {
            match plane.samples {
                Samples::U8(samples) => samples.hash(&mut hasher),
                Samples::U16(samples) => samples.hash(&mut hasher),
            }
        }
        Ok(hasher.finish())
    };
    let (data, ix) = open(path)?;
    let all = 0..ix.frame_count();
    // From start to end, and what the index believes to be held before each unit must be what the
    // decoder holds there.
    let straight = index_with_all_states(&data, &Limits::default())?;
    let mut frames = Vec::new();
    decode_frames(&data, &straight, all.clone(), &mut |n, frame| {
        frames.push(hash(n, frame)?);
        Ok(())
    })?;
    let same = |data: &[u8], ix: &VideoIndex, what: &str| {
        decode_frames(data, ix, all.clone(), &mut |n, frame| {
            if hash(n, frame)? == frames[n as usize] {
                return Ok(());
            }
            let text = format!("frame {n} differs when its segment is decoded {what}");
            Err(VideoError::InvalidInput(text))
        })
    };
    same(&data, &ix, "alone")?;
    let promised = promise_recovery(&data, &ix);
    let more = index(&promised, VideoCodec::H264, &Limits::default())?;
    same(&promised, &more, "behind a false recovery point")?;
    let units = ix.units.iter();
    if units
        .filter(|u| u.lost_references() || u.is_headless())
        .count()
        > 0
    {
        let text = "the index finds damage";
        return Err(VideoError::InvalidInput(text.into()));
    }
    println!(
        "{} pictures, {} segments, {} with false recovery points",
        ix.units.len(),
        ix.segments.len(),
        more.segments.len()
    );
    Ok(())
}

/// The stream with a recovery point message in front of every picture, most of them false: where
/// the picture is one of I slices, the index believes them.
fn promise_recovery(data: &[u8], ix: &VideoIndex) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 16 * ix.units.len());
    for unit in &ix.units {
        let bytes = &data[unit.offset..unit.offset + unit.len];
        let is_slice = |w: &[u8]| w[..3] == [0, 0, 1] && matches!(w[3] & 0x1F, 1 | 5);
        let slice = bytes.windows(4).position(is_slice).unwrap_or(0);
        out.extend(&bytes[..slice]);
        out.extend([0, 0, 1, 6, 6, 1, 0xC4, 0x80]);
        out.extend(&bytes[slice..]);
    }
    out
}

fn decode(path: &str, out: Option<&String>) -> Result<(), VideoError> {
    let (data, ix) = open(path)?;
    let mut out = match out {
        Some(path) => Some(BufWriter::new(File::create(path).map_err(failed)?)),
        None => None,
    };
    let start = Instant::now();
    decode_frames(&data, &ix, 0..ix.frame_count(), &mut |n, frame| {
        let frame = good(n, frame)?;
        match &mut out {
            Some(out) => write(out, &frame).map_err(failed),
            None => Ok(()),
        }
    })?;
    match out {
        Some(mut out) => out.flush().map_err(failed)?,
        None => {
            let time = start.elapsed().as_secs_f64() * 1e3 / f64::from(ix.frame_count());
            println!("{} frames, {time:.2} ms each", ix.frame_count());
        }
    }
    Ok(())
}

/// Grey frames get mid-grey 4:2:0 chroma, as the reference decoder writes them.
fn write(out: &mut impl Write, frame: &Frame) -> std::io::Result<()> {
    for plane in &frame.planes {
        match &plane.samples {
            Samples::U8(samples) => out.write_all(samples)?,
            Samples::U16(samples) => {
                let bytes = samples.iter().flat_map(|v| v.to_le_bytes());
                out.write_all(&bytes.collect::<Vec<u8>>())?;
            }
        }
    }
    if frame.chroma == ChromaFormat::Grey {
        let grey = 1u16 << (frame.bit_depth - 1);
        let bytes = if frame.bit_depth > 8 { 2 } else { 1 };
        let chroma = 2 * frame.width.div_ceil(2) * frame.height.div_ceil(2);
        out.write_all(&grey.to_le_bytes()[..bytes].repeat(chroma))?;
    }
    Ok(())
}
