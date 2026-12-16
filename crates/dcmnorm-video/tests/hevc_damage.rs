//! What damaged HEVC streams decode to: which frames are marked, why, and that the others are
//! right. They are compared with the frames of the sound stream, as two ways of decoding can agree on
//! the same wrong picture.
#![cfg(feature = "video-hevc")]

mod common;

use std::ops::Range;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use common::hevc::{
    idr, p, pps, pps_with_tiles, slice, Block, Slice, Sps, CRA, END_OF_SEQUENCE, END_OF_STREAM,
    RADL_N, RASL_N, SPS,
};
use common::{clip, cut, hash, is_damaged, manifest, one, run, Random};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{index, Frame, FrameStatus, Limits, Samples, VideoCodec, VideoError};
use rayon::ThreadPool;

/// Damage must not make the pictures of a small stream large.
fn limits() -> Limits {
    Limits::with_max_size(1024, 512)
}

fn decode(stream: &[u8]) -> Result<Vec<Frame>, VideoError> {
    let ix = index(stream, VideoCodec::Hevc, &limits())?;
    let (frames, result) = run(stream, &ix, 0..ix.frame_count());
    result?;
    assert_eq!(frames.len(), ix.units.len());
    Ok(frames.into_iter().map(|(_, frame)| frame).collect())
}

/// The frames, which must also come out so when each is decoded alone.
fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let frames = decode(stream).unwrap();
    let ix = index(stream, VideoCodec::Hevc, &limits()).unwrap();
    for (n, frame) in frames.iter().enumerate() {
        assert!(one(stream, &ix, n as u32) == *frame, "frame {n} alone");
    }
    frames
}

/// The bare stream of a clip, or one of the small streams of the decoder that ours is forked from.
fn bare(name: &str) -> Vec<u8> {
    if let Some(name) = name.strip_prefix("upstream/") {
        return std::fs::read(format!("{UPSTREAM}/{name}")).unwrap();
    }
    let data = clip(name).data;
    let track = elementary_stream(&data, VideoCodec::Hevc).unwrap();
    track.stream.into_owned()
}

/// Why each frame is damaged, "" for a good one.
fn reasons(frames: &[Frame]) -> Vec<&str> {
    frames
        .iter()
        .map(|f| match &f.status {
            FrameStatus::Good => "",
            FrameStatus::Damaged(reason) => reason.as_str(),
        })
        .collect()
}

/// Checks which frames are damaged, and for a part of the reason that each gives.
#[track_caller]
fn assert_reasons(stream: &[u8], expected: &[&str]) -> Vec<Frame> {
    let frames = all_frames(stream);
    let found = reasons(&frames);
    assert_eq!(found.len(), expected.len(), "{found:?}");
    for (n, (found, expected)) in found.iter().zip(expected).enumerate() {
        let fits = found.contains(expected) && found.is_empty() == expected.is_empty();
        assert!(fits, "frame {n}: {found:?}, not {expected:?}");
    }
    frames
}

/// NAL units with their start codes.
fn nals(stream: &[u8]) -> Vec<Range<usize>> {
    let codes = (0..stream.len()).filter(|&at| stream[at..].starts_with(&[0, 0, 1]));
    let starts: Vec<usize> = codes
        .map(|at| at - usize::from(at > 0 && stream[at - 1] == 0))
        .chain([stream.len()])
        .collect();
    starts.windows(2).map(|w| w[0]..w[1]).collect()
}

/// The type of a NAL unit.
fn kind(nal: &[u8]) -> u8 {
    nal[nal.iter().position(|&b| b == 1).unwrap() + 1] >> 1
}

fn is_slice(nal: &[u8]) -> bool {
    kind(nal) < 32
}

fn slices(stream: &[u8]) -> Vec<Range<usize>> {
    let all = nals(stream).into_iter();
    all.filter(|nal| is_slice(&stream[nal.clone()])).collect()
}

const UPSTREAM: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../test/files/video/hevc/upstream"
);

// ---- Clips -------------------------------------------------------------------------------------

#[test]
fn the_damaged_clips_mark_the_frames_of_the_manifest() {
    let all = manifest().into_iter().filter(|e| e["codec"] == "hevc");
    let damaged = all.filter(|e| !e["damaged_frames"].as_array().unwrap().is_empty());
    let damaged: Vec<_> = damaged.collect();
    assert_eq!(damaged.len(), 2);
    for entry in damaged {
        let name = entry["file"].as_str().unwrap();
        let frames = all_frames(&bare(name));
        let hashes = entry["decoded_sha256"].as_array().unwrap();
        assert_eq!(frames.len(), hashes.len(), "{name}");
        let marked = frames.iter().enumerate().filter(|(_, f)| is_damaged(f));
        let marked: Vec<usize> = marked.map(|(n, _)| n).collect();
        assert_eq!(
            serde_json::json!(marked),
            entry["damaged_frames"],
            "{name}: {:?}",
            reasons(&frames)
        );
        for (n, (frame, expected)) in frames.iter().zip(hashes).enumerate() {
            if !is_damaged(frame) {
                assert!(hash(frame) == *expected, "{name} frame {n}");
            }
        }
    }
}

/// Every unit of a clip once removed, references and others.
#[test]
fn a_lost_picture_damages_only_what_is_predicted_from_it() {
    for name in [
        "hevc/hevc_one_keyframe.hevc",
        "upstream/bframes3_128x128.h265",
    ] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::Hevc, &limits()).unwrap();
        let (mut references, mut others) = (0, 0);
        for (n, unit) in ix.units.iter().enumerate().skip(1) {
            let shown = unit.display_index as usize;
            let lost = cut(&stream, unit.offset..unit.offset + unit.len);
            let frames = decode(&lost).unwrap();
            assert_eq!(frames.len() + 1, plain.len());
            let left = plain.iter().enumerate().filter(|(n, _)| *n != shown);
            for (frame, (_, plain)) in frames.iter().zip(left) {
                let right = frame.planes == plain.planes;
                assert!(right || is_damaged(frame), "{name}: unit {n} lost");
            }
            let damaged = frames.iter().filter(|f| is_damaged(f)).count();
            if !unit.reference {
                assert_eq!(damaged, 0, "{name}: unit {n} lost");
                others += 1;
            } else if !unit.keyframe && ix.units.get(n + 1).is_some_and(|u| !u.keyframe) {
                assert!(damaged > 0, "{name}: unit {n} lost");
                references += 1;
            }
        }
        assert!(references > 3 && others > 3, "{references} {others}");
    }
}

#[test]
fn a_lost_slice_damages_its_picture() {
    for (name, per_picture) in [("hevc/hevc_slices.hevc", 4), ("hevc/hevc_small.mp4", 1)] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let slices = slices(&stream);
        assert_eq!(slices.len(), per_picture * plain.len(), "{name}");
        for (n, slice) in slices.into_iter().enumerate() {
            let Ok(frames) = decode(&cut(&stream, slice)) else {
                assert_eq!(per_picture, 1);
                continue;
            };
            assert_good_is_right(&frames, &plain, &format!("{name}: slice {n} lost"));
            if per_picture > 1 {
                let found = reasons(&frames);
                let own = found.iter().filter(|r| r.contains("blocks are missing"));
                assert_eq!(own.count(), 1, "{name}: slice {n} lost: {found:?}");
            }
        }
    }
}

/// How many good frames are none of `plain`, in the order of those.
fn wrong_but_good(frames: &[Frame], plain: &[Frame]) -> usize {
    let mut from = 0;
    let good = frames.iter().filter(|f| !is_damaged(f));
    good.filter(|frame| {
        let found = plain[from..].iter().position(|p| p.planes == frame.planes);
        from += found.map_or(0, |found| found + 1);
        found.is_none()
    })
    .count()
}

#[track_caller]
fn assert_good_is_right(frames: &[Frame], plain: &[Frame], what: &str) {
    assert_eq!(
        wrong_but_good(frames, plain),
        0,
        "{what}: {:?}",
        reasons(frames)
    );
}

/// The stream with every slice of the unit `unit` changed: `change` gets it from its header on.
fn changed(unit: &[u8], change: impl Fn(&mut [u8])) -> Vec<u8> {
    let mut changed = unit.to_vec();
    for nal in slices(unit) {
        let at = nal.start + unit[nal.clone()].iter().position(|&b| b == 1).unwrap() + 1;
        change(&mut changed[at..nal.end]);
    }
    changed
}

/// The first group of pictures cut short, and then the keyframe of the next one lost in every way:
/// what follows must not be predicted from the pictures in front of it unnoticed.
#[test]
fn what_follows_a_lost_keyframe_is_not_taken_for_good() {
    let retyped = |to: u8| move |nal: &mut [u8]| nal[0] = to << 1;
    let mut wrong = Vec::new();
    for name in [
        "hevc/hevc_main.hevc",
        "hevc/hevc_main10.hevc",
        "hevc/hevc_open_gop.hevc",
        "hevc/hevc_slices.hevc",
    ] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::Hevc, &limits()).unwrap();
        let keys = ix.units.iter().enumerate().filter(|(_, u)| u.keyframe);
        let keys: Vec<usize> = keys.map(|(n, _)| n).collect();
        assert!(keys.len() > 1, "{name}");
        let key = &ix.units[keys[1]];
        let unit = &stream[key.offset..key.offset + key.len];
        let after = &stream[key.offset + key.len..];
        for kept in 1..=keys[1] {
            let before = &stream[..ix.units[kept].offset];
            for (what, unit) in [
                ("gone", Vec::new()),
                ("without a header", changed(unit, |nal| nal[2..9].fill(0))),
                ("as a reserved keyframe", changed(unit, retyped(22))),
                ("as no slice", changed(unit, retyped(41))),
                ("as user data", changed(unit, retyped(51))),
                ("as a common picture", changed(unit, retyped(1))),
                ("as a leading picture", changed(unit, retyped(9))),
                ("as BLA", changed(unit, retyped(16))),
                ("as CRA", changed(unit, retyped(21))),
                ("as IDR", changed(unit, retyped(19))),
                ("gone behind an end", END_OF_SEQUENCE.to_vec()),
                ("gone behind the end", END_OF_STREAM.to_vec()),
            ] {
                let passed_over = [
                    "gone",
                    "as user data",
                    "as no slice",
                    "as a reserved keyframe",
                ];
                if kept == 1 && passed_over.contains(&what) {
                    // A decoder has to ignore reserved types. The next group goes on behind the first keyframe just as its own does, so
                    // nothing in the stream shows that there was another one.
                    continue;
                }
                let damaged = [before, &unit, after].concat();
                let frames = decode(&damaged).unwrap();
                let count = wrong_but_good(&frames, &plain);
                if count > 0 {
                    let what = format!("{name}, {kept} units, then the keyframe {what}");
                    wrong.push((count, what));
                }
            }
        }
    }
    let count: usize = wrong.iter().map(|(count, _)| count).sum();
    assert!(wrong.is_empty(), "{count} wrong but good: {wrong:#?}");
}

/// A recording that was cut anywhere, and goes on somewhere else.
#[test]
fn joined_recordings_do_not_mix() {
    for name in ["hevc/hevc_small.mp4", "hevc/hevc_open_gop.hevc"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::Hevc, &limits()).unwrap();
        let sets = &stream[..slices(&stream)[0].start];
        for to in 1..ix.units.len() {
            for from in 0..ix.units.len() {
                let parts = [
                    &stream[..ix.units[to].offset],
                    sets,
                    &stream[ix.units[from].offset..],
                ];
                let frames = decode(&parts.concat()).unwrap();
                let right = |f: &&Frame| plain.iter().any(|p| p.planes == f.planes);
                let mut good = frames.iter().filter(|f| !is_damaged(f));
                assert!(
                    good.all(|f| right(&f)),
                    "{name}: {to} units, then from {from} on"
                );
            }
        }
    }
}

/// A recording that begins anywhere, and one with a NAL unit whose header is damaged. Both are
/// compared with the sound stream, in which leading pictures have what they are predicted from.
#[test]
fn any_start_and_any_damaged_header_leave_good_frames_right() {
    for name in [
        "hevc/hevc_small.mp4",
        "hevc/hevc_open_gop.hevc",
        "hevc/hevc_slices.hevc",
        "upstream/bframes3_128x128.h265",
    ] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let slices = slices(&stream);
        let sets = &stream[..slices[0].start];
        for (n, slice) in slices.iter().enumerate() {
            let frames = decode(&[sets, &stream[slice.start..]].concat()).unwrap();
            assert_good_is_right(&frames, &plain, &format!("{name} from slice {n} on"));
        }
        for (n, nal) in nals(&stream).into_iter().enumerate() {
            let at = nal.start + stream[nal.clone()].iter().position(|&b| b == 1).unwrap() + 1;
            let mut damaged = stream.clone();
            damaged[at] |= 0x80;
            // Without any parameter set there is nothing to decode.
            let Ok(frames) = decode(&damaged) else {
                assert!(n < 4, "{name}: NAL unit {n}");
                continue;
            };
            assert_good_is_right(&frames, &plain, &format!("{name}: NAL unit {n}"));
        }
    }
}

#[test]
fn what_may_follow_the_last_picture_is_no_damage() {
    let filler = [0, 0, 0, 1, 38 << 1, 1, 0xFF, 0xFF, 0x80];
    // Of a sequence message that stands behind its picture.
    let message = [0, 0, 1, 40 << 1, 1, 5, 1, 0, 0x80];
    for name in [
        "hevc/hevc_small.mp4",
        "upstream/ctu64_wpp.h265",
        "hevc/hevc_slices.hevc",
    ] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        for end in [
            &[0][..],
            &[0; 4096],
            &filler,
            &message,
            &END_OF_SEQUENCE,
            &END_OF_STREAM,
            &[
                &filler[..],
                &[0; 100],
                &END_OF_SEQUENCE,
                &END_OF_STREAM,
                &[0; 9],
            ]
            .concat(),
            // cabac_zero_words, which make a slice longer.
            &[0, 0, 3, 0, 0, 3],
        ] {
            let frames = decode(&[&stream[..], end].concat()).unwrap();
            assert!(frames == plain, "{name}, then {end:?}");
        }
    }
}

// ---- Pictures of few blocks ---------------------------------------------------------------------

/// Pictures of one block.
fn head() -> Vec<u8> {
    let sps = Sps {
        size: (16, 16),
        raw: true,
        ..SPS
    };
    [sps.nal(), pps(0, 0)].concat()
}

/// Pictures of 4x6 blocks.
fn large_head() -> Vec<u8> {
    let sps = Sps { raw: true, ..SPS };
    [sps.nal(), pps(0, 0)].concat()
}

/// A slice of `count` grey blocks from number `at` on.
fn grey(slice: Slice, at: u32, count: usize) -> Vec<u8> {
    slice.at(at).with(&vec![Block::Flat(99); count])
}

fn flat(slice: Slice, value: u8) -> Vec<u8> {
    slice.with(&[Block::Flat(value)])
}

/// A copy of the picture at `place` of the slice's references, all of which it lists.
fn copy(slice: Slice, place: u32) -> Vec<u8> {
    let active = slice.references.len() as u32;
    Slice { active, ..slice }.with(&[Block::Copy(place)])
}

const MISSING: &str = "missing from the stream";

#[test]
fn each_block_belongs_to_one_slice() {
    let picture = || p(1, &[-1]);
    for (what, slices, reason) in [
        ("two halves", &[(0, 12), (12, 12)][..], ""),
        ("a gap", &[(0, 11), (12, 12)], "1 of 24 blocks are missing"),
        ("no end", &[(0, 12), (12, 11)], "1 of 24 blocks are missing"),
        ("no start", &[(12, 12)], "12 of 24 blocks are missing"),
        ("an overlap", &[(0, 13), (12, 12)], "already decoded"),
        ("a late one", &[(0, 12), (11, 13)], "already decoded"),
        ("too many", &[(0, 12), (12, 13)], "did not end"),
        ("behind the end", &[(0, 24), (24, 1)], "cannot be read"),
    ] {
        println!("{what}");
        let mut stream = [large_head(), grey(idr(), 0, 24)].concat();
        for &(at, count) in slices {
            stream.extend(grey(picture(), at, count));
        }
        assert_reasons(&stream, &["", reason]);
    }
}

/// Decoding that has lost its way usually ends too early, and then something is left.
#[test]
fn a_slice_ends_where_its_data_does() {
    let start = [large_head(), grey(idr(), 0, 24)].concat();
    let whole = [start, grey(p(1, &[-1]), 0, 24)].concat();
    let next = grey(p(2, &[-2]), 0, 24);
    for (rest, reason) in [
        (&[0; 100][..], ""),
        // cabac_zero_words
        (&[0, 0, 3, 0, 0, 3], ""),
        (&[1], "data is left"),
        (&[0, 0, 0x80], "data is left"),
    ] {
        assert_reasons(&[&whole, rest, &next].concat(), &["", reason, ""]);
    }
    let cut_short = &whole[..whole.len() - 1];
    assert_eq!(decode(cut_short).unwrap().len(), 2);
    assert!(is_damaged(&decode(cut_short).unwrap()[1]));
}

/// A block that fails leaves nothing behind for when a repeated slice decodes it again. But the picture stays
/// damaged: what else of the first slice is wrong, nobody knows.
#[test]
fn a_repeated_slice_starts_anew() {
    // With tiles the second slice can come twice in the same picture.
    let tiled = |slice| Slice {
        tiles: true,
        ..slice
    };
    let values = |slice, value| {
        let half = |at| tiled(slice).at(at).with(&[Block::Flat(value); 12]);
        [half(0), half(12)].concat()
    };
    let sps = Sps { raw: true, ..SPS };
    let head = [sps.nal(), pps_with_tiles()].concat();
    let start = [head, values(idr(), 20), values(p(1, &[-1]), 200)].concat();
    let last = Slice {
        active: 4,
        ..tiled(p(2, &[-1, -2]))
    };
    let first = [start, grey(last, 0, 12)].concat();
    // The first quarter of block 12 is a copy of the first picture, then the data ends.
    let failing = last.at(12).with(&[Block::Unfinished(3)]);
    let row = [
        Block::Flat(50),
        Block::Copy(0),
        Block::Flat(50),
        Block::Flat(50),
    ];
    let rest = [last.at(12).with(&row), grey(last, 16, 8)].concat();
    let plain = assert_reasons(&[&first[..], &rest].concat(), &["", "", ""]);
    let why = "the slice at block 12";
    let frames = assert_reasons(&[&first[..], &failing, &rest].concat(), &["", "", why]);
    // Block 13 has no neighbour with a vector, and so copies the picture before. If block 12 still had
    // its vector, it would take that one over.
    assert!(frames[2].planes == plain[2].planes);
}

/// A picture may be kept for as long as one likes if it is a long-term reference (8.3.1 is about distances
/// that are used). A short-term one must not be more than 2^15 away.
#[test]
fn only_short_term_references_can_be_too_far_away() {
    let sps = Sps {
        size: (16, 16),
        raw: true,
        long_term: true,
        ..SPS
    };
    let start = [sps.nal(), pps(0, 0), flat(idr(), 10)].concat();
    let far = 32768 / 8 + 1;

    // The order count starts again every second picture.
    let long_term = |n: i32, cycles: u32| Slice {
        long_term: Some(cycles),
        uses_long_term: true,
        active: 2,
        ..p(8 * n, &[-8])
    };
    let pictures = (1..far + 10).map(|n| {
        let slice = long_term(n, n as u32 / 2);
        match n % 2 {
            0 => slice.with(&[Block::Copy(1)]),
            _ => flat(slice, 20),
        }
    });
    let stream = [start.clone(), pictures.collect::<Vec<_>>().concat()].concat();
    let frames = decode(&stream).unwrap();
    assert_eq!(frames.len(), far as usize + 10);
    let marked = frames.iter().position(is_damaged);
    assert_eq!(marked, None, "{:?}", reasons(&frames).last());
    for (n, frame) in frames.iter().enumerate().skip(1) {
        assert!(
            frame.planes == frames[if n % 2 == 0 { 0 } else { 1 }].planes,
            "{n}"
        );
    }

    // As far away as 32 bits allow. There is no such picture, and nothing overflows.
    let cycles = (1 << 27) - 1;
    let stream = [start, long_term(1, cycles).with(&[Block::Copy(1)])].concat();
    assert_reasons(&stream, &["", MISSING]);

    let short_term = |n: i32| {
        let references: &'static [i32] = match n {
            1 => &[-8],
            _ => Box::leak(Box::new([-8, -8 * n])),
        };
        p(8 * n, references)
    };
    let pictures: Vec<u8> = (1..far).flat_map(|n| copy(short_term(n), 0)).collect();
    let start = [head(), flat(idr(), 10), pictures].concat();
    let last = short_term(far);
    for (last, why) in [
        // It is kept, but not in the list.
        (flat(last, 20), ""),
        (copy(last, 1), "too far away in order"),
    ] {
        let frames = decode(&[&start[..], &last].concat()).unwrap();
        let reasons = reasons(&frames);
        let (last, before) = reasons.split_last().unwrap();
        assert_eq!(before.len(), far as usize);
        let marked = before.iter().position(|reason| !reason.is_empty());
        assert_eq!(marked, None, "{:?}", marked.map(|n| before[n]));
        assert!(
            last.contains(why) && last.is_empty() == why.is_empty(),
            "{last}"
        );
    }
}

/// Differences of vectors have 16 bits (7.4.9.9).
#[test]
fn a_vector_difference_out_of_range_is_damage() {
    let sps = Sps {
        size: (32, 32),
        raw: true,
        ..SPS
    };
    // So that each corner, and all that lies beyond it, has a value of its own.
    let corners = [10, 60, 110, 160].map(Block::Flat);
    let start = [sps.nal(), pps(0, 0), idr().with(&corners)].concat();
    let rest = [Block::Flat(200); 3];
    let decoded = |x, y, why| {
        let blocks = [&[Block::Moved(x, y)], &rest[..]].concat();
        let stream = [&start[..], &p(1, &[-1]).with(&blocks)].concat();
        assert_reasons(&stream, &["", why]).pop().unwrap()
    };
    let (low, high) = (-32768, 32767);
    for (x, y, value) in [
        (0, 0, 10),
        (1 << 8, 0, 60),
        (low, low, 10),
        (high, low, 60),
        (low, high, 110),
        (high, high, 160),
    ] {
        let frame = decoded(x, y, "");
        let Samples::U8(luma) = &frame.planes[0].samples else {
            panic!("8 bits")
        };
        // The deblocking filter changes up to 3 samples at the edges to the other blocks.
        for row in luma.chunks(32).take(13) {
            assert_eq!(row[..13], [value; 13], "{x}, {y}");
        }
    }
    let why = "a motion vector difference out of range";
    for far in [high + 1, low - 1, 65535, 65536, -65536, 1 << 20] {
        decoded(far, 0, why);
        decoded(0, far, why);
    }
}

/// One picture of 64x32 with two tiles, wavefronts and QP differences, coded twice: as one slice, and
/// with a dependent segment from the second row of the right tile on. That row starts a new chain of
/// predicted QPs (8.6.1) either way, so the samples are the same.
#[test]
fn a_dependent_segment_at_a_row_of_a_tile_starts_the_qp_anew() {
    let start = "0000000140010c01ffff01600000030090000003000003005d99c0900000000142010101600000\
                 030090000003000003005da020821719eaf082000000014401e073c35c24";
    let whole = "000000012601ae408000200018002c04ec8d72a003cae1ee04ec8eb487900756d8f2";
    let segments = "000000012601aec2000080007004ec8d72a003cae1ee04ec8eb487b0\
                    0000000126013d800756d8f2";
    let decoded = |slices: &str| {
        let hex = [start, slices].concat();
        let stream: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        assert_reasons(&stream, &[""]).pop().unwrap()
    };
    assert!(decoded(whole) == decoded(segments));
}

/// The pictures are marked, and the rest of the parameter set holds.
#[test]
fn a_scaling_list_with_zeros_is_damage() {
    let stream = |scaling| {
        let sps = Sps {
            size: (16, 16),
            raw: true,
            scaling,
            ..SPS
        };
        let pictures = [flat(idr(), 10), copy(p(1, &[-1]), 0)].concat();
        [sps.nal(), pps(0, 0), pictures].concat()
    };
    let plain = assert_reasons(&stream(None), &["", ""]);
    for coefficient in [1, 8, 135] {
        assert!(assert_reasons(&stream(Some(coefficient)), &["", ""]) == plain);
    }
    let why = "a coefficient of a scaling list is 0";
    let frames = assert_reasons(&stream(Some(0)), &[why, why]);
    for (frame, plain) in frames.iter().zip(&plain) {
        assert!(frame.planes == plain.planes);
    }
}

/// Files have stray bytes behind their last picture. Those are no damage if it is whole.
#[test]
fn a_trailer_is_no_damage() {
    let mut trailers: Vec<Vec<u8>> = (0..=255).map(|byte| vec![byte]).collect();
    let mut random = Random::new(0x7472_6169_6C65_7273, 0);
    for length in 2..100 {
        trailers.push((0..length).map(|_| random.below(256) as u8).collect());
    }
    for start in [&[0, 0, 1][..], &[0xA7, 0, 0, 1], &[0x5C, 0, 0, 0, 1]] {
        // No header of a NAL unit: the forbidden bit, and no temporal layer.
        for header in [
            &[0xA6, 0x01][..],
            &[0x02, 0x00],
            &[0xFF, 0xFF],
            &[0x43],
            &[],
        ] {
            trailers.push([start, header].concat());
            trailers.push([start, header, &[0x9E, 0x37, 0x79]].concat());
        }
        // A type that nothing is known of, and another layer.
        trailers.push([start, &[60 << 1, 1, 0x9E, 0x37]].concat());
        trailers.push([start, &[2, 0x41, 0x9E, 0x37]].concat());
    }
    let last = [grey(p(1, &[-1]), 0, 12), grey(p(1, &[-1]), 12, 12)];
    let start = [large_head(), grey(idr(), 0, 24)].concat();
    let next = grey(p(2, &[-2]), 0, 24);
    let own = [
        [&start[..], &last.concat()].concat(),
        [&start[..], &grey(p(1, &[-1]), 0, 24)].concat(),
    ];
    let clips = [
        "upstream/ctu64_wpp.h265",
        "upstream/multi_slice_sao_deblock_256x256.h265",
    ];
    for stream in own.into_iter().chain(clips.map(bare)) {
        let plain = decode(&stream).unwrap();
        for trailer in &trailers {
            let frames = decode(&[&stream[..], trailer].concat()).unwrap();
            assert!(frames == plain, "{trailer:x?}: {:?}", reasons(&frames));
        }
    }
    // Elsewhere, and behind a picture that isn't whole, they are.
    for trailer in trailers.iter().filter(|t| t[0] != 0 && t.len() < 3) {
        let between = [&start[..], &last[0], trailer, &last[1]].concat();
        assert_reasons(&between, &["", "data is left"]);
        let inside = [&start[..], &last.concat(), trailer, &next].concat();
        assert_reasons(&inside, &["", "data is left", ""]);
        let part = [&start[..], &last[0], trailer].concat();
        assert_reasons(&part, &["", "data is left"]);
    }
}

/// What all slices of a picture must say alike tells those of another one.
#[test]
fn slices_that_contradict_each_other_are_no_picture() {
    let start = [large_head(), grey(idr(), 0, 24), grey(p(1, &[-1]), 0, 24)].concat();
    let first = grey(p(2, &[-1, -2]), 0, 12);
    let sound = grey(p(2, &[-1, -2]), 12, 12);
    assert_reasons(&[&start[..], &first, &sound].concat(), &["", "", ""]);
    let other = grey(p(2, &[-1]), 12, 12);
    assert_reasons(
        &[&start[..], &first, &other].concat(),
        &["", "", "a slice of another picture"],
    );
}

/// Behind the end of a sequence or of the stream comes a keyframe. Any other picture shows that it
/// was lost, also when the numbers fit.
#[test]
fn only_a_keyframe_follows_the_end_of_a_sequence() {
    let start = [head(), flat(idr(), 10)].concat();
    let rest = [copy(p(1, &[-1]), 0), copy(p(2, &[-1]), 0)].concat();
    let next = flat(idr(), 20);
    assert_reasons(&[&start[..], &rest].concat(), &["", "", ""]);
    for end in [END_OF_SEQUENCE, END_OF_STREAM] {
        let sound = [&start[..], &end, &next, &rest].concat();
        assert_reasons(&sound, &["", "", "", ""]);
        let lost = [&start[..], &end, &rest].concat();
        assert_reasons(&lost, &["", MISSING, "predicted from frame 1"]);
        // Only its header is lost.
        let unread = [&start[..], &end, &idr().unreadable(), &rest].concat();
        let unreadable = "lost or cannot be read";
        assert_reasons(
            &unread,
            &["", unreadable, MISSING, "predicted from frame 2"],
        );
    }
}

/// No two pictures of a sequence have the same order count. So a keyframe was lost between them.
#[test]
fn an_order_count_that_comes_again_shows_a_lost_keyframe() {
    let stream = [
        head(),
        flat(idr(), 10),
        // It keeps the keyframe, but doesn't use it.
        flat(p(1, &[-1]), 20),
        // The first one behind another keyframe.
        copy(p(1, &[-1]), 0),
        copy(p(2, &[-1]), 0),
    ];
    assert_reasons(
        &stream.concat(),
        &["", "", MISSING, "predicted from frame 2"],
    );
}

/// A picture that can't be read may have been a keyframe, if the one behind it could be the first
/// behind that.
#[test]
fn an_unreadable_picture_may_be_a_keyframe() {
    let unread = p(3, &[-1]).unreadable();
    let stream = [head(), flat(idr(), 10), unread, copy(p(1, &[-1]), 0)].concat();
    let frames = decode(&stream).unwrap();
    assert_eq!(frames.iter().filter(|f| is_damaged(f)).count(), 2);
}

/// They are no part of the set.
#[test]
fn stray_bytes_behind_a_parameter_set_are_no_damage() {
    let sps = Sps {
        size: (16, 16),
        raw: true,
        ..SPS
    };
    let pictures = [flat(idr(), 10), copy(p(1, &[-1]), 0)];
    for stray in [&[0x55][..], &[1], &[0x80], &[0, 0, 3, 1], &[0xFF; 20]] {
        let sets = [sps.nal(), stray.into(), pps(0, 0), stray.into()].concat();
        assert_reasons(&[&sets[..], &pictures.concat()].concat(), &["", ""]);
        // Not another set either.
        let between = [&head()[..], &pictures[0], &sets, &pictures[1]].concat();
        assert_reasons(&between, &["", ""]);
        let clip = bare("hevc/hevc_small.mp4");
        let nals = nals(&clip).into_iter().map(|nal| &clip[nal]);
        let nals = nals.map(|nal| match kind(nal) {
            33 | 34 => [nal, stray].concat(),
            _ => nal.to_vec(),
        });
        let changed: Vec<u8> = nals.flatten().collect();
        assert!(decode(&changed).unwrap() == decode(&clip).unwrap());
    }
}

/// A decoder ignores what it doesn't know (7.4.2.2), and messages are none of its business.
#[test]
fn reserved_units_and_damaged_messages_are_passed_over() {
    let pictures = [flat(idr(), 10), copy(p(1, &[-1]), 0)];
    let message = |first: u8| vec![0, 0, 1, first, 1, 5, 1, 0, 0x80];
    let reserved = [10..=15, 22..=31, 41..=47].into_iter().flatten();
    let reserved = reserved.map(|kind: u8| message(kind << 1));
    for passed in reserved.chain([message(39 << 1 | 0x80), message(40 << 1 | 0x80)]) {
        let stream = [&head()[..], &pictures[0], &passed, &pictures[1]].concat();
        assert_reasons(&stream, &["", ""]);
    }
}

/// The sequence started anew in front of it all the same.
#[test]
fn an_impossible_header_behind_a_lost_keyframe_does_not_hide_that() {
    let sps = Sps {
        size: (16, 16),
        raw: true,
        long_term: true,
        ..SPS
    };
    let kept = |slice: Slice| Slice {
        long_term: Some(1),
        ..slice
    };
    let stream = [
        sps.nal(),
        pps(0, 0),
        flat(idr(), 10),
        flat(kept(p(1, &[-1])), 20),
        flat(kept(p(2, &[-1])), 30),
        // The count comes again, and the reference is out of range.
        flat(
            Slice {
                long_term: Some(1 << 30),
                ..p(1, &[-1])
            },
            40,
        ),
        copy(kept(p(3, &[-1])), 0),
    ];
    let unread = "cannot be read";
    assert_reasons(&stream.concat(), &["", "", "", unread, MISSING]);
}

/// A set that doesn't end where it should is damaged, also if it makes sense.
#[test]
fn a_damaged_parameter_set_makes_those_before_it_doubtful() {
    let good = pps(0, 0);
    // Its last bit, which is set, is one of the data.
    let mut longer = good.clone();
    *longer.last_mut().unwrap() &= longer[longer.len() - 1] - 1;
    longer.push(0x80);
    let start = [head(), flat(idr(), 10)].concat();
    let last = copy(p(1, &[-1]), 0);
    assert_reasons(&[&start[..], &good, &last].concat(), &["", ""]);
    let doubtful = "parameter sets may be lost";
    assert_reasons(&[&start[..], &longer, &last].concat(), &["", doubtful]);
    // The next good one ends the doubt.
    let next = [&longer[..], &good, &last].concat();
    assert_reasons(&[&start[..], &next].concat(), &["", ""]);
    // It is all there is.
    let sps = Sps {
        size: (16, 16),
        raw: true,
        ..SPS
    };
    let only = [sps.nal(), longer, flat(idr(), 10)].concat();
    assert_reasons(&only, &[doubtful]);
}

/// A slice whose NAL unit header is damaged was there all the same. So were the parameter sets.
#[test]
fn a_damaged_nal_unit_header_is_not_passed_over() {
    let pictures = [flat(idr(), 10), copy(p(1, &[-1]), 0), copy(p(2, &[-1]), 0)];
    let forbidden = |nal: &mut Vec<u8>| nal[3] |= 0x80;
    // nuh_temporal_id_plus1
    let no_layer = |nal: &mut Vec<u8>| nal[4] &= !7;
    for damage in [forbidden, no_layer] {
        let mut damaged = pictures.clone();
        damage(&mut damaged[1]);
        let unread = "cannot be read";
        assert_reasons(&[head(), damaged.concat()].concat(), &["", unread, MISSING]);

        let [first, second, third] = &pictures;
        let set = |mut set: Vec<u8>| {
            damage(&mut set);
            [&head()[..], first, &set, second, third].concat()
        };
        assert_reasons(&set(pps(0, 0)), &["", "", ""]);
        let doubtful = "parameter sets may be lost";
        assert_reasons(&set(pps_with_tiles()), &["", doubtful, doubtful]);
    }
    let mut slices = [grey(idr(), 0, 12), grey(idr(), 12, 12)];
    forbidden(&mut slices[1]);
    let stream = [large_head(), slices.concat()].concat();
    // It can't be told from a trailer, but its blocks are missing.
    assert_reasons(&stream, &["12 of 24 blocks are missing"]);
    let next = [grey(idr(), 0, 12), grey(idr(), 12, 12)].concat();
    assert_reasons(&[stream, next].concat(), &["cannot be read", ""]);
}

/// The leading pictures behind it would take the pictures in front of it for their references.
#[test]
fn a_damaged_end_of_a_sequence_still_ends_it() {
    let start = [head(), flat(idr(), 10), flat(p(1, &[-1]), 20)].concat();
    let next = [
        flat(slice(CRA, 4, &[-3]), 50),
        copy(slice(RASL_N, 3, &[-2, 1]), 0),
        flat(p(5, &[-1]), 60),
    ]
    .concat();
    let sound = [&start[..], &next].concat();
    assert_reasons(&sound, &["", "", "", "", ""]);
    for end in [END_OF_SEQUENCE, END_OF_STREAM] {
        let [a, b, c, kind, layer] = end;
        for end in [[a, b, c, kind | 0x80, layer], [a, b, c, kind, 0]] {
            let stream = [&start[..], &end, &next].concat();
            assert_reasons(&stream, &["", "", MISSING, "", ""]);
        }
    }
}

/// A keyframe is shown behind all pictures before it, and those that aren't "leading" behind it.
#[test]
fn the_order_around_keyframes_shows_a_lost_one() {
    let keyframe = |poc, references| flat(slice(CRA, poc, references), 50);
    for (what, pictures, reasons) in [
        (
            "a keyframe in front of what was there",
            [
                flat(idr(), 10),
                flat(p(1, &[-1]), 20),
                flat(p(5, &[-4]), 30),
                keyframe(3, &[-2]),
                copy(slice(RASL_N, 2, &[-1]), 0),
            ],
            // Shown: 0, 1, 5, then those of the next sequence.
            ["", "", "", MISSING, ""],
        ),
        (
            "a picture in front of its keyframe",
            [
                flat(idr(), 10),
                flat(p(1, &[-1]), 20),
                keyframe(4, &[]),
                flat(p(6, &[-2]), 30),
                copy(p(3, &[1]), 0),
            ],
            ["", "", "", "", MISSING],
        ),
        (
            "a leading picture behind its keyframe",
            [
                flat(idr(), 10),
                flat(p(1, &[-1]), 20),
                flat(p(2, &[-1]), 30),
                copy(slice(RADL_N, 3, &[-1]), 0),
                flat(p(4, &[-2]), 40),
            ],
            ["", "", "", MISSING, ""],
        ),
    ] {
        println!("{what}");
        assert_reasons(&[head(), pictures.concat()].concat(), &reasons);
    }
}

/// Only the start of a sequence can bring another sequence parameter set into force.
#[test]
fn a_new_sequence_parameter_set_shows_a_lost_keyframe() {
    let other = Sps {
        size: (16, 16),
        raw: true,
        reorder: 1,
        ..SPS
    };
    let second = copy(p(1, &[-1]), 0);
    let with = |set: &[u8]| [&head()[..], &flat(idr(), 10), set, &second].concat();
    assert_reasons(&with(&head()), &["", ""]);
    assert_reasons(&with(&other.nal()), &["", MISSING]);
    let start = [head(), flat(idr(), 10), other.nal(), flat(idr(), 20)];
    assert_reasons(&[&start.concat()[..], &second].concat(), &["", "", ""]);
}

/// The work for a slice must not grow with those before it, nor must one be prepared in vain.
#[test]
fn very_many_repeated_slices_take_no_time() {
    let sps = Sps { raw: true, ..SPS };
    let tiled = |slice: Slice| Slice {
        // The lists go around.
        active: 15,
        tiles: true,
        ..slice
    };
    let whole = |slice: Slice| [grey(tiled(slice), 0, 12), grey(tiled(slice), 12, 12)].concat();
    let head = [
        sps.nal(),
        pps_with_tiles(),
        whole(idr()),
        whole(p(1, &[-1])),
    ]
    .concat();
    let last = tiled(p(2, &[-1, -2]));
    assert_reasons(&[&head[..], &whole(last)].concat(), &["", "", ""]);
    for (what, repeated) in [
        ("of blocks that are there", last.at(11).nal()),
        ("that fail", last.at(12).nal()),
    ] {
        let mut stream = [&head[..], &grey(last, 0, 12)].concat();
        (0..100_000).for_each(|_| stream.extend(&repeated));
        let start = Instant::now();
        let frames = decode(&stream).unwrap();
        println!("{what}: {:?}", start.elapsed());
        assert!(start.elapsed() < Duration::from_secs(20), "{what}");
        assert_eq!(frames.len(), 3, "{what}");
        assert_eq!(frames.iter().filter(|f| is_damaged(f)).count(), 1);
    }
}

// ---- Every length ------------------------------------------------------------------------------

/// Cut anywhere, the frames before the cut are right and good, and the cut one is marked.
#[test]
fn every_truncation_is_noticed() {
    for name in ["hevc/hevc_small.mp4", "upstream/ctu64_wpp.h265"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let whole = index(&stream, VideoCodec::Hevc, &limits()).unwrap();
        // In these clips the last bytes of a picture are those of its last slice.
        let ends = whole.units.iter().map(|u| {
            let unit = &stream[u.offset..u.offset + u.len];
            // Not counting the zeros in front of the next start code.
            u.offset + unit.iter().rposition(|&b| b != 0).unwrap() + 1
        });
        let ends: Vec<usize> = ends.collect();
        let first = slices(&stream)[0].start;
        for len in 0..stream.len() {
            let Ok(frames) = decode(&stream[..len]) else {
                // Not even a slice header.
                assert!(len < first + 16, "{name} cut to {len} bytes");
                continue;
            };
            let what = format!("{name} cut to {len} bytes");
            assert_good_is_right(&frames, &plain, &what);
            let damaged = frames.iter().filter(|f| is_damaged(f)).count();
            let complete = ends.iter().filter(|&&end| end <= len).count();
            assert_eq!(frames.len() - damaged, complete, "{what}");
        }
    }
}

// ---- Random damage -----------------------------------------------------------------------------

const SEED: u64 = 79;
const MUTATIONS: u32 = 20_000;
const LIMIT: Duration = Duration::from_secs(2);

/// What each mutation does, in turn.
const KINDS: [&str; 8] = [
    "flip a bit",
    "change bytes",
    "cut bytes out",
    "repeat bytes",
    "cut the end off",
    "remove a slice",
    "remove a reference picture",
    "several changes",
];

/// Streams of up to 17 KB: our own, and those of upstream with about every tool there is.
fn small_streams() -> Vec<(String, Vec<u8>)> {
    let files = std::fs::read_dir(UPSTREAM).unwrap();
    let names = files.map(|file| file.unwrap().file_name().into_string().unwrap());
    let mut names: Vec<String> = names
        .filter(|name| name.ends_with(".h265") && !name.starts_with("tiles_hm_lf"))
        .map(|name| format!("upstream/{name}"))
        .collect();
    names.sort();
    names.push("hevc/hevc_small.mp4".into());
    let streams = names.into_iter().map(|name| (name.clone(), bare(&name)));
    let streams: Vec<_> = streams
        .filter(|(_, s)| s.len() <= 17_000 && index(s, VideoCodec::Hevc, &limits()).is_ok())
        .collect();
    assert_eq!(streams.len(), 29);
    streams
}

struct Small {
    name: String,
    stream: Vec<u8>,
    frames: Vec<Frame>,
    slices: Vec<Range<usize>>,
    /// Units that are references and no keyframes.
    references: Vec<Range<usize>>,
}

fn mutate(small: &Small, kind: usize, random: &mut Random) -> Vec<u8> {
    let mut data = small.stream.clone();
    let at = random.below(data.len());
    let longest = 1 << random.below(12);
    let end = (at + 1 + random.below(longest)).min(data.len());
    match kind {
        0 => data[at] ^= 1 << random.below(8),
        1 => {
            for _ in 0..1 + random.below(8) {
                let at = random.below(data.len());
                data[at] = random.below(256) as u8;
            }
        }
        2 => drop(data.drain(at..end)),
        3 => {
            let run = data[at..end].to_vec();
            data.splice(end..end, run);
        }
        4 => data.truncate(at),
        5 => {
            data = cut(
                &data,
                small.slices[random.below(small.slices.len())].clone(),
            )
        }
        6 if small.references.is_empty() => {}
        6 => {
            let lost = small.references[random.below(small.references.len())].clone();
            data = cut(&data, lost);
        }
        _ => {
            for _ in 0..2 + random.below(3) {
                if data.is_empty() {
                    break;
                }
                let changed = Small {
                    stream: data,
                    name: String::new(),
                    frames: Vec::new(),
                    slices: Vec::new(),
                    references: Vec::new(),
                };
                data = mutate(&changed, random.below(5), random);
            }
        }
    }
    data
}

/// How many frames come out, how many of them damaged, and how many wrong but good.
fn try_mutation(small: &[Small], pools: &[ThreadPool; 2], number: u32) -> [u32; 3] {
    let mut random = Random::new(SEED, number);
    let kind = number as usize % KINDS.len();
    let small = &small[number as usize / KINDS.len() % small.len()];
    let data = mutate(small, kind, &mut random);
    let Ok(frames) = decode(&data) else {
        return [0; 3];
    };
    let ix = index(&data, VideoCodec::Hevc, &limits()).unwrap();
    let n = random.below(frames.len());
    assert!(one(&data, &ix, n as u32) == frames[n], "frame {n} alone");
    // With the sound stream behind it there is something to do at the same time. One in four, for the
    // time it takes.
    if random.below(4) == 0 {
        let both = [&data[..], &small.stream].concat();
        let [single, several] = pools.each_ref().map(|pool| pool.install(|| decode(&both)));
        assert!(single == several, "threads make a difference");
    }
    let wrong = match KINDS[kind] {
        // A whole picture may come twice, and is right each time.
        "repeat bytes" | "several changes" => {
            let right = |f: &&Frame| small.frames.iter().any(|p| p.planes == f.planes);
            let good = frames.iter().filter(|f| !is_damaged(f));
            good.filter(|f| !right(f)).count()
        }
        _ => wrong_but_good(&frames, &small.frames),
    };
    if matches!(kind, 5 | 6) {
        assert_eq!(
            wrong,
            0,
            "{}, {}: {:?}",
            small.name,
            KINDS[kind],
            reasons(&frames)
        );
    }
    let damaged = frames.iter().filter(|f| is_damaged(f)).count();
    [frames.len() as u32, damaged as u32, wrong as u32]
}

/// Set MUTATION to a number from a failure message to run that mutation alone, or MUTATIONS to how
/// many there shall be.
#[test]
fn mutations_give_frames_or_errors() {
    let small = small_streams().into_iter().map(|(name, stream)| {
        let ix = index(&stream, VideoCodec::Hevc, &limits()).unwrap();
        let frames = decode(&stream).unwrap();
        assert!(!frames.iter().any(is_damaged), "{name}");
        let slices = slices(&stream);
        let references = ix.units.iter().filter(|u| u.reference && !u.keyframe);
        let references = references.map(|u| u.offset..u.offset + u.len).collect();
        Small {
            name,
            stream,
            frames,
            slices,
            references,
        }
    });
    let small: Vec<Small> = small.collect();
    let only = std::env::var("MUTATION").ok().map(|n| n.parse().unwrap());
    let count = std::env::var("MUTATIONS").map_or(MUTATIONS, |n| n.parse().unwrap());
    let numbers: Range<u32> = only.map_or(0..count, |n: u32| n..n + 1);

    let next = AtomicU32::new(numbers.start);
    let totals = Mutex::new([[0u32; 3]; KINDS.len()]);
    let slowest = Mutex::new((Duration::ZERO, 0));
    let work = || {
        let pools = [1, 3].map(|threads| {
            let pool = rayon::ThreadPoolBuilder::new().num_threads(threads);
            pool.build().unwrap()
        });
        loop {
            let number = next.fetch_add(1, Ordering::Relaxed);
            if !numbers.contains(&number) {
                return;
            }
            let begun = Instant::now();
            // The pools hold nothing that a panic could leave half done.
            let attempt = AssertUnwindSafe(|| try_mutation(&small, &pools, number));
            let outcome = std::panic::catch_unwind(attempt);
            let counts = outcome.unwrap_or_else(|_| {
                panic!("mutation {number} fails; MUTATION={number} repeats it");
            });
            let total = &mut totals.lock().unwrap()[number as usize % KINDS.len()];
            (0..3).for_each(|i| total[i] += counts[i]);
            let mut slowest = slowest.lock().unwrap();
            *slowest = (*slowest).max((begun.elapsed(), number));
        }
    };
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get());
    std::thread::scope(|scope| {
        (0..workers).for_each(|_| _ = scope.spawn(work));
    });

    let (time, number) = *slowest.lock().unwrap();
    println!("slowest: {time:.1?}, mutation {number}");
    assert!(time < LIMIT, "mutation {number} takes {time:?}");
    println!(
        "{:28}{:>8}{:>9}{:>17}",
        "", "frames", "damaged", "wrong but good"
    );
    let totals = totals.into_inner().unwrap();
    for (kind, [frames, damaged, wrong]) in KINDS.iter().zip(totals) {
        println!("{kind:28}{frames:8}{damaged:9}{wrong:17}");
    }
    if numbers.len() > 1 {
        for [frames, damaged, _] in totals {
            // Otherwise most of them never reached the decoder, or did nothing to it.
            assert!(frames > MUTATIONS / 8 && damaged > frames / 20 && damaged < frames);
        }
    }
}
