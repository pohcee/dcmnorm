//! Damages a sound bare H.264 stream in many ways, for `scripts/video-conformance.py --damage`:
//!
//! ```text
//! cargo run --release -p dcmnorm-video --example h264_damage -- STREAM [RUNS]
//! ```
//!
//! Each of its slices is removed once, decoding starts at each of its slices, and each bit of its
//! picture parameter sets is flipped once; but no more than RUNS of each (40), evenly spread. Only
//! the first pictures of a long stream are used. A frame that is marked as good must be one of the
//! undamaged stream, and the same when it is decoded alone.
//!
//! It prints a line for every run with wrong frames, and then for each kind the runs, the frames,
//! those marked as damaged, those that are wrong but good, and those that differ alone.

use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use dcmnorm_video::{
    decode_frames, index, Frame, FrameStatus, Limits, Samples, VideoCodec, VideoError, VideoIndex,
};

/// With its samples as a hash.
type Decoded = (u64, FrameStatus);

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("a stream");
    let runs = args.next().map_or(40, |runs| runs.parse().expect("RUNS"));
    let stream = std::fs::read(path).unwrap();
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let pictures = if ix.width * ix.height > 1280 * 720 {
        12
    } else {
        64
    };
    let end = ix
        .units
        .get(pictures)
        .map_or(stream.len(), |unit| unit.offset);
    let stream = &stream[..end];

    let ix = index(stream, VideoCodec::H264, &Limits::default()).unwrap();
    let clean = decode(stream, &ix, 0..ix.frame_count()).unwrap();
    // The numbers of the last picture may say that others are missing behind it, but it is whole.
    assert!(clean.iter().all(|(_, status)| *status == FrameStatus::Good));
    let clean: HashSet<u64> = clean.into_iter().map(|(hash, _)| hash).collect();

    let nals = nals(stream);
    let of = |kinds: &[u8]| {
        let found = nals
            .iter()
            .filter(|n| kinds.contains(&(stream[n.1] & 0x1F)));
        found.cloned().collect::<Vec<_>>()
    };
    let (slices, sets) = (of(&[1, 5]), of(&[7, 8]));
    let without = |(range, _): &(Range<usize>, usize)| {
        [&stream[..range.start], &stream[range.end..]].concat()
    };
    let from = |(range, _): &(Range<usize>, usize)| {
        let before = sets.iter().filter(|(set, _)| set.start < range.start);
        let mut out: Vec<u8> = before
            .flat_map(|(set, _)| &stream[set.clone()])
            .copied()
            .collect();
        out.extend(&stream[range.start..]);
        out
    };
    let pps = of(&[8])
        .into_iter()
        .flat_map(|(range, header)| 8 * (header + 1)..8 * range.end);
    let pps: Vec<usize> = pps.collect();
    let flip = |bit: &usize| {
        let mut out = stream.to_vec();
        out[bit / 8] ^= 0x80 >> (bit % 8);
        out
    };
    report(
        "remove",
        spread(&slices, runs).map(|s| (s.0.start, without(s))),
        &clean,
    );
    report(
        "start",
        spread(&slices, runs).map(|s| (s.0.start, from(s))),
        &clean,
    );
    report(
        "flip",
        spread(&pps, 4 * runs).map(|bit| (*bit, flip(bit))),
        &clean,
    );
}

/// Up to `count` of them.
fn spread<T>(all: &[T], count: usize) -> impl Iterator<Item = &T> {
    let count = count.min(all.len());
    (0..count).map(move |n| &all[n * all.len() / count])
}

fn report(kind: &str, runs: impl Iterator<Item = (usize, Vec<u8>)>, clean: &HashSet<u64>) {
    let mut counts = [0; 5];
    for (n, (at, stream)) in runs.enumerate() {
        counts[0] += 1;
        let Ok(ix) = index(&stream, VideoCodec::H264, &Limits::default()) else {
            continue;
        };
        let frames = decode(&stream, &ix, 0..ix.frame_count()).unwrap();
        let is_good = |status: &FrameStatus| *status == FrameStatus::Good;
        let good = frames.iter().filter(|(_, status)| is_good(status)).count();
        let wrong = frames
            .iter()
            .filter(|(hash, status)| is_good(status) && !clean.contains(hash));
        let wrong = wrong.count();
        let alone = (0..3).filter(|i| {
            let frame = ((n * 7 + i * frames.len() / 3) % frames.len()) as u32;
            decode(&stream, &ix, frame..frame + 1).unwrap()[..] != frames[frame as usize..][..1]
        });
        let alone = alone.count();
        if wrong + alone > 0 {
            let all = frames.len();
            println!("{kind} at {at}: {wrong} of {all} wrong but good, {alone} of 3 differ alone");
        }
        counts[1] += frames.len();
        counts[2] += frames.len() - good;
        counts[3] += wrong;
        counts[4] += alone;
    }
    let [runs, frames, damaged, wrong, alone] = counts;
    println!("= {kind} {runs} {frames} {damaged} {wrong} {alone}");
}

fn decode(data: &[u8], ix: &VideoIndex, wanted: Range<u32>) -> Result<Vec<Decoded>, VideoError> {
    let mut frames = Vec::new();
    decode_frames(data, ix, wanted, &mut |_, frame| {
        frames.push((hash(&frame), frame.status));
        Ok(())
    })?;
    Ok(frames)
}

fn hash(frame: &Frame) -> u64 {
    let mut hasher = DefaultHasher::new();
    for plane in &frame.planes {
        match &plane.samples {
            Samples::U8(samples) => samples.hash(&mut hasher),
            Samples::U16(samples) => samples.hash(&mut hasher),
        }
    }
    hasher.finish()
}

/// The NAL units with their start codes, and the position of the header byte of each.
fn nals(stream: &[u8]) -> Vec<(Range<usize>, usize)> {
    let codes = stream.windows(4).enumerate();
    let codes = codes.filter(|(_, bytes)| bytes[..3] == [0, 0, 1]);
    let starts: Vec<usize> = codes.map(|(at, _)| at).chain([stream.len()]).collect();
    starts.windows(2).map(|w| (w[0]..w[1], w[0] + 3)).collect()
}
