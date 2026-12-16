//! Decodes a bare HEVC stream and writes its samples, for scripts/video-conformance-hevc.py:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example hevc_planes -- STREAM OUT
//! cargo run --release -p dcmnorm-video --example hevc_planes -- --index STREAM
//! ```
//!
//! OUT gets every frame in display order, each as its planes one after another without padding.
//! Without OUT it decodes only, and prints the time per frame.
//!
//! `--index` decodes it as everybody else does, through the index: the whole stream, and each segment
//! on its own. Both must give the same frames in the same order, and none of them damaged. It prints
//! how many pictures and segments there are.
//!
//! A stream with a tool that we do not support ends with exit status 3 and the reason on standard
//! error, any other failure with 1.

use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufWriter, Write};
use std::process::ExitCode;
use std::time::Instant;

use dcmnorm_video::{
    decode_frames, decode_segment, hevc, index, Frame, FrameStatus, Limits, Plane, Samples,
    VideoCodec, VideoError,
};

/// The largest sides of level 6.2. Two of the conformance streams have more than 8192 lines or columns.
fn limits() -> Limits {
    Limits::with_max_size(16888, 16888)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match &args[..] {
        [option, stream] if option == "--index" => check_index(stream),
        [stream] => decode(stream, None),
        [stream, out] => decode(stream, Some(out)),
        _ => {
            eprintln!("usage: hevc_planes STREAM [OUT] | --index STREAM");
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

/// Decodes the stream through its index, and then each segment alone, and compares both with `hash`
/// of the frames that the decoder without an index gives.
fn check_index(stream: &str) -> Result<(), VideoError> {
    let wrong = VideoError::InvalidInput;
    let data = fs::read(stream).map_err(|e| wrong(e.to_string()))?;
    let ix = index(&data, VideoCodec::Hevc, &limits())?;
    let mut expected = Vec::new();
    hevc::decode_stream(&data, &limits(), &mut |planes| {
        expected.push(hash(planes.into_iter()));
        Ok(())
    })?;
    if expected.len() != ix.units.len() {
        let (listed, decoded) = (ix.units.len(), expected.len());
        let text = format!("the index has {listed} pictures, and {decoded} are decoded");
        return Err(wrong(text));
    }
    let check = |n: u32, frame: &Frame| {
        if let FrameStatus::Damaged(reason) = &frame.status {
            return Err(wrong(format!("frame {n} is damaged: {reason}")));
        }
        let planes: Vec<Vec<u8>> = frame.planes.iter().map(bytes).collect();
        if hash(planes.iter().map(Vec::as_slice)) != expected[n as usize] {
            return Err(wrong(format!("frame {n} differs")));
        }
        Ok(())
    };
    let mut count = 0;
    decode_frames(&data, &ix, 0..ix.frame_count(), &mut |n, frame| {
        count += 1;
        check(n, &frame)
    })?;
    if count != expected.len() {
        return Err(wrong(format!("only {count} frames come out")));
    }
    for (n, segment) in ix.segments.iter().enumerate() {
        let frames = decode_segment(&data, &ix, n, segment.frames.clone())?;
        if frames.len() != segment.frames.len() {
            return Err(wrong(format!("segment {n} is not complete")));
        }
        segment
            .frames
            .clone()
            .zip(&frames)
            .try_for_each(|(n, frame)| check(n, frame))?;
    }
    let units = ix.units.iter();
    let lost = units.filter(|u| u.lost_references() || u.is_headless());
    if lost.count() > 0 {
        return Err(wrong("the index finds damage".into()));
    }
    println!(
        "{} pictures, {} segments",
        ix.units.len(),
        ix.segments.len()
    );
    Ok(())
}

fn hash<'a>(planes: impl Iterator<Item = &'a [u8]>) -> u64 {
    let mut hasher = DefaultHasher::new();
    planes.for_each(|plane| plane.hash(&mut hasher));
    hasher.finish()
}

fn bytes(plane: &Plane) -> Vec<u8> {
    match &plane.samples {
        Samples::U8(samples) => samples.clone(),
        Samples::U16(samples) => samples.iter().flat_map(|s| s.to_le_bytes()).collect(),
    }
}

fn decode(stream: &str, out: Option<&String>) -> Result<(), VideoError> {
    let failed = |e: std::io::Error| VideoError::InvalidInput(e.to_string());
    let data = fs::read(stream).map_err(failed)?;
    let mut out = match out {
        Some(path) => Some(BufWriter::new(File::create(path).map_err(failed)?)),
        None => None,
    };
    let (start, mut frames) = (Instant::now(), 0u32);
    hevc::decode_stream(&data, &limits(), &mut |planes| {
        frames += 1;
        if let Some(out) = &mut out {
            for plane in planes {
                out.write_all(plane).map_err(failed)?;
            }
        }
        Ok(())
    })?;
    match out {
        Some(mut out) => out.flush().map_err(failed)?,
        None => {
            let time = start.elapsed().as_secs_f64() * 1e3 / f64::from(frames.max(1));
            println!("{frames} frames, {time:.2} ms each");
        }
    }
    Ok(())
}
